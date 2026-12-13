/**
 * Instruction placement for outbound wires.
 *
 * The canonical IR keeps a system/developer item at the position the client sent it:
 * `anthropicRequestToIR` accepts `role:"system"` inside `messages`, and Claude Code
 * uses that surface for per-turn instructions (a date line, a compaction hand-over
 * note, a rule carrying `clear_at`). Folding every one of those into a single LEADING
 * message preserves the bytes but moves the instruction ahead of the history it
 * qualifies, which changes what the model is told to obey, and turns a turn-scoped
 * rule into a permanent one. That is a prompt-integrity breach of the same kind as
 * dropping a parameter, so an adapter must fold only what it cannot express.
 *
 * This is the single planner every encoder asks, so they all agree:
 *  - `leading` — items before the conversation started. The wire's prompt-level slot
 *    (chat `messages[0]`, Anthropic `system`, Gemini `systemInstruction`, Responses
 *    `instructions`) is the faithful home for these.
 *  - `midConversation` — items after the first user turn. A wire with a message slot keeps the
 *    position; a wire without one folds them, which is a documented degradation.
 *  - `expired` — mid-conversation items whose `clear_at` scope already passed in the history the
 *    client replayed (a user message follows them). The vendor removes them from the
 *    prompt at that point, so a faithful relay keeps them out of it.
 */
import type { CacheBreakpoint, InputItem, MessageItem, ProtocolId } from './types.js';
import { capabilitiesFor } from './capabilities.js';

/** The only `clear_at` value the vendor surface defines. */
export const CLEAR_AT_NEXT_USER_MESSAGE = 'next_user_message';

/** A user turn is anything the wire delivers with the user's voice, including a tool
 *  result, which Anthropic frames as a user message. Exported because the pipeline's
 *  prefix normalisation must cut the conversation at exactly the same line this planner
 *  does — two definitions of "the conversation started" would move an item one layer
 *  before the encoders ever saw it. */
export function isUserTurn(item: InputItem): boolean {
  return item.type === 'tool_result' || (item.type === 'message' && item.role === 'user');
}

/** A system/developer message item — the only shapes an instruction slot can hold. */
export function isSystemItem(item: InputItem): item is MessageItem {
  return item.type === 'message' && (item.role === 'system' || item.role === 'developer');
}

export interface SystemPlan {
  /** Items belonging to the wire's prompt-level slot, in client order. */
  leading: MessageItem[];
  /** Mid-conversation system turns: items after the first user turn that are still in scope. */
  midConversation: MessageItem[];
  /** Items whose `clear_at` scope already passed — never sent to the model. */
  expired: MessageItem[];
}

export function planSystemPlacement(input: InputItem[]): SystemPlan {
  const firstTurn = input.findIndex(isUserTurn);
  const lastTurn = input.reduce((last, item, index) => (isUserTurn(item) ? index : last), -1);
  const leading: MessageItem[] = [];
  const midConversation: MessageItem[] = [];
  const expired: MessageItem[] = [];
  input.forEach((item, index) => {
    if (!isSystemItem(item)) return;
    // `clear_at` promises the rule dies with the turn that carried it. Only an item that
    // the client replayed AHEAD of another user turn is dead; one riding at the end of
    // the history still describes the answer being asked for.
    if (item.clearAt === CLEAR_AT_NEXT_USER_MESSAGE && firstTurn >= 0 && index > firstTurn && index < lastTurn) {
      expired.push(item);
      return;
    }
    if (firstTurn >= 0 && index > firstTurn) midConversation.push(item);
    else leading.push(item);
  });
  return { leading, midConversation, expired };
}

/** Joined text of a system item; throws through `onNonText` for a part the target
 *  wire cannot carry as an instruction. */
export function systemItemText(item: MessageItem, onNonText: () => never): string {
  return item.content.map((part) => (part.type === 'text' ? part.text : onNonText())).join('\n\n');
}

/** The breakpoint a system item declares, on the item itself or on its first text part. */
export function systemItemCache(item: MessageItem): CacheBreakpoint | undefined {
  if (item.cache) return item.cache;
  for (const part of item.content) {
    if (part.type === 'text' && part.cache) return part.cache;
  }
  return undefined;
}

export type SystemPlacementMode = 'mid-conversation' | 'fold';

/**
 * The ONE place that decides whether a wire keeps an instruction where the client put it.
 * The capability table states what the PROTOCOL can express; the operator's
 * `compatibility.foldMidConversationSystem` is the declared opt-out for a host behind that
 * wire which refuses a shape the protocol allows. An adapter must not branch on its own
 * protocol id for this, or the table and the wire drift apart.
 */
export function systemPlacementFor(
  protocol: ProtocolId,
  compatibility?: { foldMidConversationSystem?: boolean },
): SystemPlacementMode {
  if (compatibility?.foldMidConversationSystem === true) return 'fold';
  return capabilitiesFor(protocol).midConversationSystem ? 'mid-conversation' : 'fold';
}
