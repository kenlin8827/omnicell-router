import type { CanonicalRequest, InputItem, MessageItem } from '../ir/types.js';
import type { CompressionConfig } from '../config/types.js';
import type { ChatMessage } from '../types/openai.js';
import { compressToolOutputs, formatCompressionLog, CompressionStats } from './tool-output.js';
import { compressWithHeadroom, formatHeadroomLog, HeadroomResult } from './headroom.js';
import { injectCaveman } from './caveman.js';
import { chatRequestToIR, irToChatRequest } from '../ir/adapters/openai-chat.js';
import { planSystemPlacement, isSystemItem, isUserTurn } from '../ir/system-placement.js';

/** Text of the system message `irToChatRequest` built from `instructions`. */
function instructionText(message: ChatMessage): string | undefined {
  const content = message.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return undefined;
  return content.map((part) => (part.type === 'text' ? part.text ?? '' : '')).filter(Boolean).join('\n\n');
}

/**
 * Write the compressed history back without relocating instructions.
 *
 * The restore used to prepend EVERY input-owned system/developer item, which put a
 * turn-scoped instruction (Claude Code's date line, its compaction hand-over note)
 * ahead of the history it qualifies — the relocation the adapters no longer perform.
 * The sidecar may also rewrite an instruction, and its contract is to compress
 * history, not policy, so the ORIGINALS always win and every echo the sidecar
 * returned is discarded (this is what prevents a duplicated instruction):
 *  - `leading` originals go back in front, in client order;
 *  - a mid original keeps the position the sidecar left for it, which preserves
 *    the item and its cache breakpoints verbatim;
 *  - a mid original whose echo the sidecar removed is appended at the END rather
 *    than hoisted to the front: keeping the text is mandatory, changing what it
 *    governs is not.
 *
 * The projection is built with NO `compatibility`, so the Chat encoder always
 * gives a mid-conversation instruction its own message; a FOLDED projection is
 * therefore impossible here, and there is deliberately no hoisting write-back to
 * fall into it. A canonical mid item is restored at its own index, and the wire
 * that actually serves the request decides where it lands.
 */
function systemMatchKey(item: MessageItem): string {
  // A non-text part has no comparable rendering, so it keys as a marker that can
  // never match an echo: the original is preserved verbatim at the end instead.
  return item.content.map((part) => (part.type === 'text' ? part.text : '\u0000non-text')).join('\n\n');
}

export function restoreSystemItems(original: InputItem[], restored: InputItem[]): InputItem[] {
  const plan = planSystemPlacement(original);
  const pending = plan.midConversation.map((item) => ({ item, key: systemMatchKey(item), used: false }));
  const firstTurn = restored.findIndex(isUserTurn);
  const body: InputItem[] = [];
  restored.forEach((item, index) => {
    if (!isSystemItem(item)) { body.push(item); return; }
    if (firstTurn >= 0 && index <= firstTurn) return; // leading echo: the original is prepended
    const entry = pending.find((candidate) => !candidate.used && candidate.key === systemMatchKey(item));
    if (entry) { entry.used = true; body.push(entry.item); }
  });
  return [...plan.leading, ...body, ...pending.filter((entry) => !entry.used).map((entry) => entry.item)];
}

export interface CompressionOutcome {
  rtk: CompressionStats | null;
  headroom: HeadroomResult | null;
  /** Diagnostic when the optional Chat sidecar cannot be projected or written back. */
  headroomSkippedReason?: string;
  cavemanInjected: boolean;
}

export async function applyCompression(
  request: CanonicalRequest,
  config: CompressionConfig | undefined,
  sessionId?: string,
): Promise<CompressionOutcome> {
  const outcome: CompressionOutcome = { rtk: null, headroom: null, cavemanInjected: false };
  if (!config) return outcome;
  outcome.rtk = compressToolOutputs(request, config.rtk?.enabled);
  const rtkLog = formatCompressionLog(outcome.rtk);
  if (rtkLog) console.log(rtkLog);

  if (config.headroom?.enabled && config.headroom.url) {
    // Headroom's documented /v1/compress contract is Chat. The projection is
    // confined to this OPTIONAL external-service boundary, never execution IR.
    try {
      const projected = irToChatRequest(request, request.model);
      const result = await compressWithHeadroom(projected.messages, request.model, config.headroom, sessionId);
      if (result) {
        // `irToChatRequest` folds `instructions` + input system/developer text
        // into ONE leading system message. Only the instructions-owned slot may
        // be rewritten: `request.input` is the canonical payload and must stay
        // untouched, otherwise its system/developer items (and cache breakpoints)
        // vanish from every downstream adapter while the response stays 200.
        if (!request.instructions) {
          // All instructions belong to the input. Restore their original
          // roles and scopes even when the transcript starts with a user.
          const messages = projected.messages[0]?.role === 'system' && result.messages[0]?.role === 'system'
            ? result.messages.slice(1)
            : result.messages;
          const restored = chatRequestToIR({ ...projected, messages });
          request.input = restoreSystemItems(request.input, restored.input);
        } else {
          const folded = projected.messages[0];
          const foldedText = folded && folded.role === 'system' ? instructionText(folded) : undefined;
          const prefix = `${request.instructions}\n\n`;
          const inputSuffix = foldedText?.startsWith(prefix) ? foldedText.slice(prefix.length) : '';
          const compressed = result.messages[0];
          const compressedText = compressed && compressed.role === 'system' ? instructionText(compressed) : undefined;
          if (compressedText === undefined) {
            // The sidecar changed the leading system's shape. Splitting it back
            // into instructions vs input would silently drop prompt text.
            throw new Error('headroom returned a non-system leading message');
          }
          const suffix = inputSuffix ? `\n\n${inputSuffix}` : '';
          const keptInputSuffix = Boolean(suffix && compressedText.endsWith(suffix));
          const nextInstructions = keptInputSuffix
            ? compressedText.slice(0, -suffix.length)
            : compressedText;
          // Apply the compressed conversation history (messages after the folded
          // leading system message) while always preserving input-owned
          // system/developer items verbatim. Restore before mutating `request` so
          // a conversion failure fails open without partial writes.
          const restoredBody = chatRequestToIR({ ...projected, messages: result.messages.slice(1) });
          request.instructions = nextInstructions;
          request.input = restoreSystemItems(request.input, restoredBody.input);
        }
        outcome.headroom = result;
        const log = formatHeadroomLog(result);
        if (log) console.log(log);
      }
    } catch (err) {
      // Any failure on this optional boundary fails open to the original input.
      outcome.headroomSkippedReason = err instanceof Error ? err.message : String(err);
      console.warn(`[compression:headroom] projection/write-back failed (${outcome.headroomSkippedReason}) — passthrough`);
    }
  }
  if (config.caveman?.enabled) {
    const level = config.caveman.level ?? 'full';
    outcome.cavemanInjected = injectCaveman(request, level);
    if (outcome.cavemanInjected) console.log(`[compression:caveman] injected level=${level}`);
  }
  return outcome;
}

export type { CompressionStats } from './tool-output.js';
export type { HeadroomResult } from './headroom.js';
export { CAVEMAN_LEVELS } from './caveman-prompts.js';
export type { CavemanLevel } from './caveman-prompts.js';
