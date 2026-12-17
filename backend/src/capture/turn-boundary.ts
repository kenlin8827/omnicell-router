import { createHash } from 'node:crypto';
import type { CanonicalRequest, InputItem } from '../ir/types.js';

/**
 * How a request relates to the turn sequence. `compaction_handover` is a
 * `ambiguous_compaction` whose shrink is a client verdict, not a guess: the
 * request opens with a declared compaction preamble (`compaction-handover.ts`),
 * so it RESUMES the turn the history belonged to instead of minting a new one.
 * `isPromptStart` is unchanged by that — it stays the structural answer the
 * classifier gave.
 */
export type TurnDecision =
  | 'new_prompt'
  | 'continuation'
  | 'ambiguous_compaction'
  | 'compaction_handover'
  | 'no_prompt';

export interface TurnIdentity {
  turnIndex: number | null;
  isPromptStart: boolean;
  turnDecision: TurnDecision;
}

export const NO_TURN: TurnIdentity = {
  turnIndex: null, isPromptStart: false, turnDecision: 'no_prompt',
};

export interface TurnAssignment extends TurnIdentity {
  messageCount: number;
}

/** Structural write-time boundary over canonical items, never prompt text. */
export function classifyTurnBoundary(
  input: readonly InputItem[] | undefined,
  prevMessageCount: number | undefined,
): { isPromptStart: boolean; turnDecision: TurnDecision; messageCount: number } {
  const list = Array.isArray(input) ? input : [];
  const messageCount = list.length;
  let lastUserIndex = -1;
  for (let index = messageCount - 1; index >= 0; index--) {
    if (list[index]?.type === 'message' && list[index].role === 'user') {
      lastUserIndex = index;
      break;
    }
  }
  if (lastUserIndex < 0) return { isPromptStart: false, turnDecision: 'no_prompt', messageCount };
  for (let index = messageCount - 1; index > lastUserIndex; index--) {
    if (list[index]?.type === 'tool_result') {
      return { isPromptStart: false, turnDecision: 'continuation', messageCount };
    }
  }
  if (prevMessageCount !== undefined) {
    if (messageCount < prevMessageCount) {
      return { isPromptStart: true, turnDecision: 'ambiguous_compaction', messageCount };
    }
    if (lastUserIndex < prevMessageCount) {
      return { isPromptStart: false, turnDecision: 'continuation', messageCount };
    }
  }
  return { isPromptStart: true, turnDecision: 'new_prompt', messageCount };
}

/**
 * True when the message list contains a user message and no `tool_result` trails
 * after the last user message (i.e. not a tool-loop continuation and not prompt-less).
 */
export function hasUserPromptWithoutTrailingToolResult(
  input: readonly InputItem[] | undefined,
): boolean {
  const list = Array.isArray(input) ? input : [];
  let lastUserIndex = -1;
  for (let index = list.length - 1; index >= 0; index--) {
    if (list[index]?.type === 'message' && list[index].role === 'user') {
      lastUserIndex = index;
      break;
    }
  }
  if (lastUserIndex < 0) return false;
  for (let index = list.length - 1; index > lastUserIndex; index--) {
    if (list[index]?.type === 'tool_result') return false;
  }
  return true;
}

/** Cursor key for a stream that opened without declared instructions. */
export const NO_INSTRUCTIONS_FAMILY = 'none';

/**
 * Identity of the CONVERSATION STREAM a request belongs to — a hash of the
 * declared instructions (the system prompt), never of the message list.
 *
 * One client session id routinely carries several independent request streams
 * at once: Claude Code sends its title namer, its security monitor and the real
 * agent loop with the SAME `x-claude-code-session-id`. They share a session but
 * not a message sequence, so a single `lastMessageCount` cursor lets a
 * two-message monitor call reset the baseline of a two-hundred-message agent
 * loop — the agent's next request then reads as a fresh prompt (measured:
 * 42 turns for 6 real prompts). The declared instructions are the one
 * structural fact that separates those streams: they are fixed per family and
 * never grow, while the message list is exactly what varies.
 *
 * Only the DECLARED instructions are hashed. Items the client placed mid
 * conversation (a dated reminder, a compaction hand-over note) are part of the
 * message sequence and change over time, so folding them in would split one
 * stream into many.
 */
/** The text of one message item, for the family key's fallback path. */
function instructionText(item: InputItem): string {
  if (item.type !== 'message') return '';
  if (item.role !== 'system' && item.role !== 'developer') return '';
  const parts = item.content.map((part) =>
    part.type === 'text' || part.type === 'refusal' ? part.text : '',
  );
  return parts.filter(Boolean).join('\n');
}

/**
 * Family key of a REQUEST, resolving the instructions the same way the purpose
 * classifier does.
 *
 * `turnFamilyKey(request.instructions)` alone is inert on every surface that keeps the
 * system prompt as message items: the chat adapter never lifts them into `instructions`,
 * so EVERY chat and plugin request hashed to `NO_INSTRUCTIONS_FAMILY` and the helper
 * calls shared one baseline with the agent loop again — the exact regression the family
 * cursor exists to prevent. The declared `instructions` win when present (Anthropic and
 * Responses), otherwise the LEADING run of system/developer items is the stream's stable
 * head. Items after the first user/assistant item belong to the message sequence and are
 * never folded in.
 */
export function turnFamilyOf(
  request: Pick<CanonicalRequest, 'instructions' | 'input'>,
): string {
  if (request.instructions?.trim()) return turnFamilyKey(request.instructions);
  const leading: string[] = [];
  for (const item of request.input ?? []) {
    if (item.type !== 'message') break;
    if (item.role !== 'system' && item.role !== 'developer') break;
    const text = instructionText(item);
    if (text) leading.push(text);
  }
  if (!leading.length) return NO_INSTRUCTIONS_FAMILY;
  return turnFamilyKey(leading.join('\n\n'));
}

export function turnFamilyKey(instructions: string | undefined): string {
  const text = instructions?.trim() ?? '';
  if (!text) return NO_INSTRUCTIONS_FAMILY;
  return createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 16);
}
