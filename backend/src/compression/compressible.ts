import type { ContentPart, TextPart } from '../ir/types.js';

/** Only plain text may be rewritten; markers, signatures and spans stay verbatim. */
export function isCompressibleText(part: ContentPart): part is TextPart {
  return part.type === 'text' && !part.cache && !part.signature && !part.annotations?.length && !part.logprobs?.length;
}
