/**
 * A client's compaction HAND-OVER preamble: the user message a harness sends
 * after it has rewritten and shrunk its own history (Claude Code's
 * `"This session is being continued from a previous conversation…"`).
 *
 * The message list a request carries after a compaction is a NEW, shorter
 * sequence — the client re-sends a summary plus a tail of recent turns. Read
 * purely structurally, that shrink is indistinguishable from a client that
 * dropped history for any other reason, so the write-time boundary calls it
 * `ambiguous_compaction` and mints a fresh turn for it (measured on a production
 * session: 14 of 32 turns were compaction artifacts, not prompts).
 *
 * This recognizer is the missing fact. It is WRITER-SIDE and narrow on purpose:
 *
 * - it reads ONE position (the first `user` message), not a search through the
 *   body, so a model or a summary that merely quotes the sentence cannot trip it;
 * - it matches a PREFIX of that message, and only the first
 *   {@link MAX_PREAMBLE_PROBE_CHARS} characters of it, so a preamble with a
 *   different second sentence still matches and a long quotation does not;
 * - an unrecognized wording is not an error: the caller keeps the structural
 *   verdict, which OVER-counts a turn rather than merging two real prompts into
 *   one. A missed match costs a number in a column; a false match would hide a
 *   user's prompt inside the previous turn, so the asymmetry is deliberate.
 *
 * `isPromptStart` is deliberately NOT derived from this: it feeds bandit
 * attribution (`RoutingDecision.isPrimary`), and a turn counter is the only
 * thing that should learn about a client's compaction cycle.
 *
 * KNOWN RESIDUAL, and it is not solvable from the body — do not "fix" it with a
 * heuristic: a post-compaction body can END with a prompt the user typed after
 * the hand-over (`[preamble+summary, …, user 'now also rotate the logs']`). The
 * body shrank, so the boundary cannot tell that trailing user message from a
 * re-sent tail item of the rewritten history — both sit at an index BELOW the
 * pre-compaction message count, and the count itself is all the boundary keeps
 * (no prompt text, by design). Recognising the hand-over therefore merges that
 * prompt into the resumed turn instead of minting one. The opposite policy —
 * treating every hand-over that ends with a user message as a new prompt —
 * brings back the measured 14-of-32 phantom turns, because a resumed history
 * ends with a user message far more often than with an assistant answer. The
 * honest resolution is a CLIENT-DECLARED fact (a marker on the prompt that
 * follows a compaction), so this recognizer stays narrow and the ambiguity is
 * recorded here rather than guessed at.
 */
import type { InputItem } from '../ir/types.js';

/**
 * Closed table of client preambles. One line per client wording — a new
 * harness is a new entry, never a looser pattern, so a match always names a
 * protocol fact somebody read off a client.
 */
export const COMPACTION_HANDOVER_PREAMBLES: readonly RegExp[] = [
  // Claude Code 2.x, after either an auto-compaction or `/compact`.
  /^this session is being continued from a previous conversation/i,
];

/** How much of the message is inspected. A preamble is one sentence; a body
 *  that merely CONTAINS the sentence further in is not one. */
export const MAX_PREAMBLE_PROBE_CHARS = 200;

function textOf(item: InputItem): string {
  if (item.type !== 'message') return '';
  return item.content
    .map((part) => (part.type === 'text' ? part.text : ''))
    .join('');
}

/**
 * True when this request opens with a declared compaction hand-over.
 *
 * "Opens with" is literal: the FIRST `user` message must start with a known
 * preamble. Leading `system` items (a dated reminder, the hand-over note the
 * client also folds into `system`) do not disqualify it, and no later position
 * is examined.
 */
export function isCompactionHandover(input: readonly InputItem[] | undefined): boolean {
  const list = Array.isArray(input) ? input : [];
  const firstUser = list.find((item) => item.type === 'message' && item.role === 'user');
  if (!firstUser) return false;
  const head = textOf(firstUser).trimStart().slice(0, MAX_PREAMBLE_PROBE_CHARS);
  if (!head) return false;
  return COMPACTION_HANDOVER_PREAMBLES.some((pattern) => pattern.test(head));
}
