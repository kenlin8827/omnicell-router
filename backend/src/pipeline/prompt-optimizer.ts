import type { CanonicalRequest, InputItem, Usage } from '../ir/types.js';
import { isSystemItem, isUserTurn } from '../ir/system-placement.js';

export class PromptOptimizer {
  /**
   * Stable system/developer prefix with lossless items. Carrier adapters own
   * any protocol-required joining; this layer never trims text, rewrites roles
   * or discards structured parts and their cache metadata.
   *
   * Position is part of the prompt, so only the LEADING run of system/developer
   * items is normalised into one contiguous prefix. An instruction the client
   * placed after the first user turn is an instruction addressed at that turn
   * (Claude Code's date line and its compaction hand-over note both arrive that
   * way); moving it to the front makes every later turn see it as session-wide
   * policy, and rewrites the bytes every cached request starts with. Such items
   * flow to the encoders where the client put them, and each wire decides what
   * it can express there.
   */
  public static normalizeMessages(request: CanonicalRequest): InputItem[] {
    const input = request.input;
    const firstTurn = input.findIndex(isUserTurn);
    // With no user turn there is no conversation to interrupt, so every instruction
    // belongs to the prefix (the pre-ADR behaviour, and what a system-only request needs).
    const bound = firstTurn < 0 ? input.length : firstTurn;
    const prefix: InputItem[] = [];
    const rest: InputItem[] = [];
    input.forEach((item, index) => {
      if (index < bound && isSystemItem(item)) prefix.push(item);
      else rest.push(item);
    });
    if (prefix.length === 0) return input;
    return [...prefix, ...rest];
  }

  public static extractCachedTokens(usage?: Usage): number {
    return usage?.cachedInputTokens ?? 0;
  }
}
