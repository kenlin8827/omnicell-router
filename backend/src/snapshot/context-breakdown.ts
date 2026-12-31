/**
 * Context breakdown of one stored snapshot request (ADR-0038).
 *
 * The gateway holds no tokenizer, so section sizes are estimated from the
 * request's UTF-8 bytes with the SAME constant the prefix advisory uses
 * (`PROMPT_BYTES_PER_TOKEN`). The TOTAL used/window figure is a different
 * fact: the provider-reported prompt tokens of the trace plus the served
 * model's declared context window.
 *
 * Sections are STRUCTURAL canonical IR item kinds — the only categories a
 * gateway can observe without guessing at client-side concepts (instruction
 * files, skills, auto-compact buffers). A section with no items stays in the
 * list at zero so the view never shifts rows between requests.
 *
 * Media parts are counted, never byte-estimated: base64 payloads are offloaded
 * by the snapshot store, and a provider's vision token rules are not known
 * here.
 */
import { PROMPT_BYTES_PER_TOKEN } from '../config/defaults.js';
import type { CompressionTrace } from '../compression/index.js';
import type { ContentPart, ToolDef } from '../ir/types.js';
import type { SnapshotRequestView } from './types.js';

export type ContextCategoryKey =
  | 'system'
  | 'userMessages'
  | 'assistantMessages'
  | 'thinking'
  | 'toolCalls'
  | 'toolResults'
  | 'tools'
  | 'other';

/** Fixed display order; every key is always present in `categories`. */
export const CONTEXT_CATEGORY_ORDER: readonly ContextCategoryKey[] = [
  'system',
  'userMessages',
  'assistantMessages',
  'thinking',
  'toolCalls',
  'toolResults',
  'tools',
  'other',
];

/** Child key for a tool_result whose callId matches no tool_call in the request. */
export const UNKNOWN_TOOL_NAME = 'unknown';

/** Fixed child order for tool-definition rows (`ToolDef.type`). */
const TOOL_DEF_TYPES: readonly ToolDef['type'][] = ['function', 'custom', 'builtin', 'extension'];

export interface ContextBreakdownRow {
  key: string;
  bytes: number;
  tokens: number;
  items: number;
}

export interface ContextBreakdownCategory extends ContextBreakdownRow {
  key: ContextCategoryKey;
  children?: ContextBreakdownRow[];
}

export interface ContextBreakdown {
  categories: ContextBreakdownCategory[];
  /** Sum of all category byte estimates, divided once by the shared constant. */
  estimatedTokens: number;
  /** Media parts excluded from the text estimate. */
  mediaParts: number;
}

/** Session-level gateway compression counts over the trace ring. */
export interface SessionCompressionStats {
  /** Requests compressed by at least one gateway stage. */
  compressedTurns: number;
  rtkTurns: number;
  headroomTurns: number;
  cavemanTurns: number;
  /** Requests where the optional headroom stage failed open. */
  skippedTurns: number;
}

export interface SessionContextBreakdown extends ContextBreakdown {
  requestId: string;
  turnIndex: number | null;
  timestamp: number;
  model: string;
  /** Provider-reported prompt tokens of this request (post-gateway-compression). */
  usedTokens: number | null;
  /** Served model's declared context window; null when undeclared/unknown. */
  windowTokens: number | null;
  /** usedTokens / windowTokens * 100, one decimal; null when either is unknown. */
  usedPercent: number | null;
  /** max(0, windowTokens - usedTokens); null when either is unknown. */
  freeTokens: number | null;
  /** True when the trace recorded a gateway compression stage for this request. */
  compressed: boolean;
  /**
   * Client context compactions observed in the session's traces: requests whose
   * turn decision is `compaction_handover` or `ambiguous_compaction`.
   */
  compactionCount: number;
  /** Gateway compression counts over the session's traces. */
  gatewayCompression: SessionCompressionStats;
}

export interface SessionContextInput {
  requestId: string;
  turnIndex: number | null;
  timestamp: number;
  model: string;
  request: SnapshotRequestView;
  usedTokens: number | null;
  windowTokens: number | null;
  compressed: boolean;
  compactionCount: number;
  gatewayCompression: SessionCompressionStats;
}

function tokensOf(bytes: number): number {
  return Math.round(bytes / PROMPT_BYTES_PER_TOKEN);
}

function contentBytes(parts: readonly ContentPart[] | undefined): { bytes: number; media: number } {
  let bytes = 0;
  let media = 0;
  for (const part of parts ?? []) {
    switch (part.type) {
      case 'text':
      case 'refusal':
        bytes += Buffer.byteLength(part.text, 'utf8');
        break;
      case 'file':
        if (part.source.kind === 'content') {
          const nested = contentBytes(part.source.parts);
          bytes += nested.bytes;
          media += nested.media;
        } else {
          media++;
        }
        if (part.filename) bytes += Buffer.byteLength(part.filename, 'utf8');
        if (part.context) bytes += Buffer.byteLength(part.context, 'utf8');
        break;
      case 'image':
      case 'audio':
      case 'video':
        media++;
        break;
      case 'extension':
        bytes += Buffer.byteLength(JSON.stringify(part.payload ?? null), 'utf8');
        break;
    }
  }
  return { bytes, media };
}

interface Tally {
  bytes: number;
  items: number;
}

/** Estimate the structural sections of one pre-compression snapshot request. */
export function contextBreakdownOf(request: SnapshotRequestView): ContextBreakdown {
  const buckets = new Map<ContextCategoryKey, Tally>(
    CONTEXT_CATEGORY_ORDER.map((key) => [key, { bytes: 0, items: 0 }]),
  );
  const add = (key: ContextCategoryKey, bytes: number, items = 1): void => {
    const bucket = buckets.get(key)!;
    bucket.bytes += bytes;
    bucket.items += items;
  };

  let mediaParts = 0;

  if (request.instructions && request.instructions.length > 0) {
    add('system', Buffer.byteLength(request.instructions, 'utf8'));
  }

  // Tool-result attribution needs the call map before results are tallied.
  const toolNames = new Map<string, string>();
  for (const item of request.input ?? []) {
    if (item.type !== 'tool_call') continue;
    const callId = item.callId ?? item.id;
    if (callId) toolNames.set(callId, item.name);
  }

  const toolResultTools = new Map<string, Tally>();

  for (const item of request.input ?? []) {
    switch (item.type) {
      case 'message': {
        const { bytes, media } = contentBytes(item.content);
        mediaParts += media;
        if (item.role === 'system') add('system', bytes);
        else if (item.role === 'assistant') add('assistantMessages', bytes);
        else add('userMessages', bytes); // user | developer
        break;
      }
      case 'reasoning': {
        let bytes = item.text ? Buffer.byteLength(item.text, 'utf8') : 0;
        for (const entry of item.summary ?? []) bytes += Buffer.byteLength(entry, 'utf8');
        add('thinking', bytes);
        break;
      }
      case 'tool_call':
        add('toolCalls', Buffer.byteLength(item.name, 'utf8') + Buffer.byteLength(item.arguments, 'utf8'));
        break;
      case 'tool_result': {
        const { bytes, media } = contentBytes(item.content);
        mediaParts += media;
        add('toolResults', bytes);
        const toolName = toolNames.get(item.callId) ?? UNKNOWN_TOOL_NAME;
        const entry = toolResultTools.get(toolName) ?? { bytes: 0, items: 0 };
        entry.bytes += bytes;
        entry.items += 1;
        toolResultTools.set(toolName, entry);
        break;
      }
      case 'compaction':
      case 'item_reference':
      case 'extension':
        add('other', Buffer.byteLength(JSON.stringify(item), 'utf8'));
        break;
    }
  }

  const toolDefs = request.tools ?? [];
  const toolDefChildren = new Map<string, Tally>();
  for (const def of toolDefs) {
    const bytes = Buffer.byteLength(JSON.stringify(def), 'utf8');
    add('tools', bytes);
    const entry = toolDefChildren.get(def.type) ?? { bytes: 0, items: 0 };
    entry.bytes += bytes;
    entry.items += 1;
    toolDefChildren.set(def.type, entry);
  }

  const categories: ContextBreakdownCategory[] = CONTEXT_CATEGORY_ORDER.map((key) => {
    const bucket = buckets.get(key)!;
    const category: ContextBreakdownCategory = {
      key,
      bytes: bucket.bytes,
      tokens: tokensOf(bucket.bytes),
      items: bucket.items,
    };
    if (key === 'toolResults' && toolResultTools.size > 0) {
      category.children = [...toolResultTools.entries()]
        .map(([name, entry]) => ({
          key: name,
          bytes: entry.bytes,
          tokens: tokensOf(entry.bytes),
          items: entry.items,
        }))
        .sort((a, b) => b.bytes - a.bytes || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    }
    if (key === 'tools' && toolDefChildren.size > 0) {
      category.children = TOOL_DEF_TYPES.filter((type) => toolDefChildren.has(type)).map((type) => {
        const entry = toolDefChildren.get(type)!;
        return { key: type, bytes: entry.bytes, tokens: tokensOf(entry.bytes), items: entry.items };
      });
    }
    return category;
  });

  const totalBytes = categories.reduce((sum, c) => sum + c.bytes, 0);
  return { categories, estimatedTokens: tokensOf(totalBytes), mediaParts };
}

/** Minimal trace slice the session counts read (an `ExecutionTrace` fits). */
export interface SessionContextTrace {
  turnDecision: string;
  request: { compression?: CompressionTrace };
}

/**
 * Count the session-level compression facts the context view shows:
 * gateway compression stages per request and client context compactions.
 */
export function sessionContextCountsOf(traces: readonly SessionContextTrace[]): {
  compactionCount: number;
  gatewayCompression: SessionCompressionStats;
} {
  let compactionCount = 0;
  const gatewayCompression: SessionCompressionStats = {
    compressedTurns: 0,
    rtkTurns: 0,
    headroomTurns: 0,
    cavemanTurns: 0,
    skippedTurns: 0,
  };
  for (const trace of traces) {
    if (trace.turnDecision === 'compaction_handover' || trace.turnDecision === 'ambiguous_compaction') {
      compactionCount++;
    }
    const c = trace.request.compression;
    if (!c) continue;
    let compressed = false;
    if (c.rtk) {
      gatewayCompression.rtkTurns++;
      compressed = true;
    }
    if (c.headroom) {
      gatewayCompression.headroomTurns++;
      compressed = true;
    }
    if (c.caveman) {
      gatewayCompression.cavemanTurns++;
      compressed = true;
    }
    if (compressed) gatewayCompression.compressedTurns++;
    if (c.headroomSkippedReason) gatewayCompression.skippedTurns++;
  }
  return { compactionCount, gatewayCompression };
}

/** Full console payload for one stored snapshot request. */
export function sessionContextBreakdownOf(input: SessionContextInput): SessionContextBreakdown {
  const breakdown = contextBreakdownOf(input.request);
  const windowTokens =
    typeof input.windowTokens === 'number' && Number.isFinite(input.windowTokens) && input.windowTokens > 0
      ? input.windowTokens
      : null;
  const usedTokens =
    typeof input.usedTokens === 'number' && Number.isFinite(input.usedTokens) ? input.usedTokens : null;
  const usedPercent =
    windowTokens !== null && usedTokens !== null
      ? Math.round((usedTokens / windowTokens) * 1000) / 10
      : null;
  const freeTokens =
    windowTokens !== null && usedTokens !== null ? Math.max(0, windowTokens - usedTokens) : null;
  return {
    ...breakdown,
    requestId: input.requestId,
    turnIndex: input.turnIndex,
    timestamp: input.timestamp,
    model: input.model,
    usedTokens,
    windowTokens,
    usedPercent,
    freeTokens,
    compressed: input.compressed,
    compactionCount: input.compactionCount,
    gatewayCompression: input.gatewayCompression,
  };
}
