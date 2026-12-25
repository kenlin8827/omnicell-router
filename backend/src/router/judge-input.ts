import type {
  CanonicalRequest,
  ContentPart,
  InputItem,
  MessageItem,
  ToolDef,
  ToolResultItem,
} from '../ir/types.js';

/**
 * The judge is a cheap first-turn decision aid, not a second conversation. Its
 * input is a compact digest assembled around the CURRENT user prompt:
 *
 *   header (tool roster + system digest + image marker)
 *   current user prompt (reserved, never dropped)
 *   last 3 completed turns (tool traffic collapsed to name + size)
 *
 * Budgets are approximate chars (4 chars ≈ 1 token). They bound the judge
 * call without requiring a tokenizer on the request path.
 */
const CHARS_PER_TOKEN = 4;
const TOTAL_TOKENS = 3000;
const CURRENT_PROMPT_TOKENS = 1500;
const HEADER_TOKENS = 60;
const HISTORY_TURNS = 3;
const HISTORY_ITEM_TOKENS = 300;

const TOTAL_CHARS = TOTAL_TOKENS * CHARS_PER_TOKEN;
const CURRENT_PROMPT_CHARS = CURRENT_PROMPT_TOKENS * CHARS_PER_TOKEN;
const HEADER_CHARS = HEADER_TOKENS * CHARS_PER_TOKEN;
const HISTORY_ITEM_CHARS = HISTORY_ITEM_TOKENS * CHARS_PER_TOKEN;
const SYSTEM_DIGEST_CHARS = 100;
const TOOL_ROSTER_LIMIT = 12;
const ELISION = '\n…[elided]…\n';

export interface JudgeInput {
  /** What the judge model sees in its `state` field. */
  state: string;
  /**
   * Cache material: the rendered state PLUS the untruncated current prompt.
   * Two requests whose visible digest collides must not share a decision when
   * their actual current asks differ.
   */
  cacheIdentity: string;
}

function textOf(parts: readonly ContentPart[]): string {
  return parts
    .map((part) => (part.type === 'text' || part.type === 'refusal' ? part.text : ''))
    .filter(Boolean)
    .join('\n');
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

type JudgeMediaKind = 'image' | 'audio' | 'video' | 'file';

const JUDGE_MEDIA_ORDER: readonly JudgeMediaKind[] = ['image', 'audio', 'video', 'file'];

function collectMediaKinds(parts: readonly ContentPart[], out: Set<JudgeMediaKind>): void {
  for (const part of parts) {
    if (part.type === 'image' || part.type === 'audio' || part.type === 'video') {
      out.add(part.type);
    } else if (part.type === 'file') {
      if (part.source.kind === 'content') collectMediaKinds(part.source.parts, out);
      else out.add('file');
    }
  }
}

function mediaMarkers(parts: readonly ContentPart[]): string[] {
  const kinds = new Set<JudgeMediaKind>();
  collectMediaKinds(parts, kinds);
  return JUDGE_MEDIA_ORDER.filter((k) => kinds.has(k)).map((k) => `[${k} attached]`);
}

function truncateHead(text: string, max: number): string {
  if (text.length <= max) return text;
  if (max <= 1) return text.slice(0, max);
  return `${text.slice(0, max - 1)}…`;
}

/** Keep both ends: task statements lead, acceptance criteria trail. */
function truncateMiddle(text: string, max: number): string {
  if (text.length <= max) return text;
  if (max <= ELISION.length + 2) return text.slice(0, max);
  const room = max - ELISION.length;
  const head = Math.ceil((room * 5) / 7);
  const tail = room - head;
  return `${text.slice(0, head)}${ELISION}${text.slice(text.length - tail)}`;
}

function toolName(tool: ToolDef): string {
  if (tool.type === 'function') return tool.function.name;
  if (tool.type === 'custom') return tool.name;
  if (tool.type === 'builtin') return tool.kind;
  return `extension:${String(tool.protocol)}`;
}

function toolRoster(tools: readonly ToolDef[] | undefined): string[] {
  if (!tools?.length) return [];
  const names = [...new Set(tools.map(toolName).filter(Boolean))];
  const shown = names.slice(0, TOOL_ROSTER_LIMIT);
  const more = names.length - shown.length;
  return [`tools(${tools.length}): ${shown.join(', ')}${more > 0 ? `, +${more} more` : ''}`];
}

function systemDigest(request: CanonicalRequest): string {
  const instructions = typeof request.instructions === 'string' ? request.instructions.trim() : '';
  if (instructions) return truncateHead(oneLine(instructions), SYSTEM_DIGEST_CHARS);
  for (const item of request.input) {
    if (item.type !== 'message' || (item.role !== 'system' && item.role !== 'developer')) continue;
    const text = oneLine(textOf(item.content));
    if (text) return truncateHead(text, SYSTEM_DIGEST_CHARS);
  }
  return '';
}

function lastUserIndex(input: readonly InputItem[]): number {
  for (let i = input.length - 1; i >= 0; i--) {
    const item = input[i];
    if (item.type === 'message' && item.role === 'user') return i;
  }
  return -1;
}

/** Group prior items into turns at user-message boundaries. */
function completedTurns(input: readonly InputItem[]): InputItem[][] {
  const turns: InputItem[][] = [];
  let current: InputItem[] = [];
  for (const item of input) {
    const startsTurn = item.type === 'message' && item.role === 'user';
    if (startsTurn && current.length > 0) {
      turns.push(current);
      current = [];
    }
    current.push(item);
  }
  if (current.length > 0) turns.push(current);
  return turns;
}

function toolNamesByCall(input: readonly InputItem[]): Map<string, string> {
  const names = new Map<string, string>();
  for (const item of input) {
    if (item.type !== 'tool_call') continue;
    names.set(item.id, item.name);
    if (item.callId) names.set(item.callId, item.name);
  }
  return names;
}

function renderMessage(item: MessageItem, maxChars: number): string {
  const text = oneLine(textOf(item.content));
  if (text) return `${item.role}: ${truncateHead(text, maxChars)}`;
  const markers = mediaMarkers(item.content);
  return markers.length > 0 ? `${item.role}: ${markers.join(' ')}` : '';
}

function renderToolResult(item: ToolResultItem, names: Map<string, string>): string {
  const name = names.get(item.callId) || 'unknown';
  const chars = textOf(item.content).length;
  return `tool: [tool_result ${name}, ${chars} chars${item.isError ? ', error' : ''}]`;
}

function renderTurn(items: readonly InputItem[], names: Map<string, string>): string {
  const lines: string[] = [];
  for (const item of items) {
    if (item.type === 'message') {
      // System/developer is summarized once in the header, never repeated as
      // conversation history.
      if (item.role === 'system' || item.role === 'developer') continue;
      const line = renderMessage(item, HISTORY_ITEM_CHARS);
      if (line) lines.push(line);
      continue;
    }
    if (item.type === 'tool_call') {
      lines.push(`assistant: [tool_call ${item.name}]`);
      continue;
    }
    if (item.type === 'tool_result') {
      lines.push(renderToolResult(item, names));
    }
    // Reasoning, item references and opaque extensions carry no routing signal
    // worth their tokens; the visible turn text and tool shape are enough.
  }
  return lines.join('\n');
}

function historyDigest(priorItems: readonly InputItem[], budget: number): string {
  if (priorItems.length === 0 || budget <= 0) return '';
  const turns = completedTurns(priorItems).slice(-HISTORY_TURNS);
  const names = toolNamesByCall(priorItems);
  const blocks: string[] = [];
  let remaining = budget;
  // Walk newest → oldest so the budget is spent on the turns closest to now.
  for (let i = turns.length - 1; i >= 0; i--) {
    if (remaining <= 0) break;
    const block = renderTurn(turns[i], names);
    if (!block) continue;
    if (block.length <= remaining) {
      blocks.push(block);
      remaining -= block.length + 1;
      continue;
    }
    blocks.push(truncateMiddle(block, remaining));
    break;
  }
  return blocks.reverse().join('\n');
}

/**
 * Build the judge's `state` and its cache identity.
 *
 * The current user prompt gets a reserved budget and is assembled by keeping
 * its head AND tail. History prepends only the last 3 turns and fills whatever
 * budget remains; oldest turns are the first to go. This is deliberately the
 * inverse of a whole-input head slice, which could cut the current ask off.
 */
export function buildJudgeInput(request: CanonicalRequest): JudgeInput {
  const currentIndex = lastUserIndex(request.input);
  const currentItem = currentIndex >= 0 ? request.input[currentIndex] : undefined;
  const priorItems = currentIndex >= 0 ? request.input.slice(0, currentIndex) : request.input;
  const currentText = currentItem && currentItem.type === 'message' ? textOf(currentItem.content) : '';
  const currentMarkers = currentItem && currentItem.type === 'message' ? mediaMarkers(currentItem.content) : [];
  const renderedCurrent = currentText
    ? `user: ${truncateMiddle(currentText, CURRENT_PROMPT_CHARS)}`
    : currentMarkers.length > 0
      ? `user: ${currentMarkers.join(' ')}`
      : '';

  const allMedia = new Set<JudgeMediaKind>();
  for (const item of request.input) {
    if (item.type === 'message' || item.type === 'tool_result') {
      collectMediaKinds(item.content, allMedia);
    }
  }
  const headerMediaMarkers = JUDGE_MEDIA_ORDER.filter((k) => allMedia.has(k)).map((k) => `[${k} attached]`);

  const digest = systemDigest(request);
  const headerParts = [
    ...toolRoster(request.tools),
    ...headerMediaMarkers,
    ...(digest ? [`system: ${digest}`] : []),
  ];
  const header = truncateHead(headerParts.join('\n'), HEADER_CHARS);

  const used = header.length + (header && renderedCurrent ? 2 : 0) + renderedCurrent.length;
  const history = historyDigest(priorItems, TOTAL_CHARS - used);
  const stateParts = [header, renderedCurrent, history ? `conversation history:\n${history}` : ''].filter(Boolean);
  const state = stateParts.join('\n\n');

  // The raw current ask is appended to the cache material so two requests that
  // render the same (possibly truncated) digest never share a decision when
  // their actual prompts differ.
  const currentMarker = currentMarkers.length > 0 ? `\n${currentMarkers.join(' ')}` : '';
  return {
    state,
    cacheIdentity: `${state}\n---\n${currentText}${currentMarker}`,
  };
}
