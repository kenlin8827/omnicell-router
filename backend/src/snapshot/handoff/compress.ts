import type { HandoffMessage, HandoffPart, HandoffTranscript } from './transcript.js';

/**
 * Handoff modes (ADR-0039 §8).
 *
 * `fork` keeps every stored part verbatim — the target receives a true branch
 * of the conversation. `compact` is the agent-client semantics: a MODEL reads
 * the conversation and writes a structured handoff summary that replaces it
 * (`summarize.ts`); this module supplies the input bounding for that call.
 * `trim` is the mechanical compression applied to the neutral transcript
 * before any writer runs: zero model calls, deterministic (same input → same
 * file), and honest about what it removes (omission placeholders stay in the
 * text stream).
 *
 * Trim rules (each one targets bulk that carries no continuation value):
 *   - `thinking` parts are dropped — reasoning is neither reproducible nor
 *     resendable (clients never resend prior thinking), so it only inflates.
 *   - `image` parts become a `[image omitted]` text placeholder — the count of
 *     attachments stays visible, the base64 payload does not travel.
 *   - `toolResult` text is truncated to the limit with a marker naming the
 *     original size. The message SHELL (toolCallId / toolName / isError) is
 *     always kept so the call/result pairing stays valid.
 *   - `toolCall` parts, user/assistant/system text, and message order are kept
 *     verbatim — that is the narrative being handed off.
 */

export type HandoffMode = 'fork' | 'compact' | 'trim';

export interface CompressionStats {
  thinkingParts: number;
  imageParts: number;
  truncatedToolResults: number;
  /** JSON size of the message list before/after, for the console's "-X%" line. */
  charsBefore: number;
  charsAfter: number;
}

/**
 * Tool results longer than this are cut with a size marker. The trim MODE uses
 * the small limit (bulk is what it exists to remove); the compact mode's
 * summarizer-input pass uses a larger one, because the model can still mine
 * detail out of a long result that a target client would merely re-read.
 */
export const TRIM_TOOL_RESULT_LIMIT = 500;

const OMITTED_IMAGE = '[image omitted]';

function truncateToolText(text: string, limit: number): { text: string; truncated: boolean } {
  if (text.length <= limit) return { text, truncated: false };
  return {
    text: `${text.slice(0, limit)}\n…[truncated, ${text.length} chars total]`,
    truncated: true,
  };
}

export function compressTranscript(
  t: HandoffTranscript,
  opts: { toolResultLimit?: number } = {}
): { transcript: HandoffTranscript; stats: CompressionStats } {
  const limit = opts.toolResultLimit ?? TRIM_TOOL_RESULT_LIMIT;
  let thinkingParts = 0;
  let imageParts = 0;
  let truncatedToolResults = 0;
  const charsBefore = JSON.stringify(t.messages).length;
  const messages: HandoffMessage[] = [];

  for (const msg of t.messages) {
    const content: HandoffPart[] = [];
    let resultTruncated = false;
    for (const part of msg.content) {
      switch (part.type) {
        case 'thinking':
          thinkingParts++;
          break;
        case 'image':
          imageParts++;
          content.push({ type: 'text', text: OMITTED_IMAGE });
          break;
        case 'text': {
          if (msg.role === 'toolResult') {
            const cut = truncateToolText(part.text, limit);
            if (cut.truncated) resultTruncated = true;
            content.push({ type: 'text', text: cut.text });
          } else if (part.text) {
            content.push(part);
          }
          break;
        }
        case 'toolCall':
          content.push(part);
          break;
      }
    }
    if (resultTruncated) truncatedToolResults++;
    if (!content.length) {
      // A message that was ONLY thinking disappears entirely. An emptied
      // toolResult keeps a shell — dropping it would orphan the tool call.
      if (msg.role === 'toolResult') {
        content.push({ type: 'text', text: '[result omitted]' });
      } else {
        continue;
      }
    }
    messages.push({ ...msg, content });
  }

  return {
    transcript: { ...t, messages },
    stats: {
      thinkingParts,
      imageParts,
      truncatedToolResults,
      charsBefore,
      charsAfter: JSON.stringify(messages).length,
    },
  };
}
