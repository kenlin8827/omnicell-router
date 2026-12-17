import type { CanonicalRequest } from '../ir/types.js';
import { planSystemPlacement } from '../ir/system-placement.js';

/** A declared JSON contract, not merely a request that happens to mention JSON. */
export function declaresJsonContract(request: CanonicalRequest): boolean {
  return request.text?.format?.type === 'json_object' || request.text?.format?.type === 'json_schema';
}

export function hasToolsOrSchema(request: CanonicalRequest): boolean {
  return declaresJsonContract(request) || Boolean(request.tools?.length);
}

/**
 * Size of a request's FIXED PREFIX — the instruction text and the tool
 * definitions, which one conversation re-sends unchanged on every request.
 *
 * A measurement, never an input to routing, admission or caching. The gateway
 * relays these bytes verbatim: pruning a tool definition an agent has not
 * called yet, or rewriting a schema, breaches prompt integrity (`AGENTS.md`:
 * every tool definition survives with its parameters, and a parameter with no
 * faithful target is refused rather than dropped), and a prefix that moved
 * between requests would breach the cache gate's stable-prefix rule. The figure
 * exists so the console can show an operator how much of a session's prompt is
 * this repeated prefix and which CLIENT-side lever shrinks it — see
 * `docs/design/prefix-overhead.md`.
 */
export interface PrefixBytes {
  /** Instruction text: `instructions` plus every leading
   *  system item, joined with the separator the encoders use. */
  systemBytes: number;
  /** Tool definitions as serialized JSON; `0` when the request declares none. */
  toolsBytes: number;
}

/** One shared encoder: allocating one per call would add a Uint8Array per
 *  string to a path that already serializes the same bytes for the wire. */
const encoder = new TextEncoder();
const BLOCK_SEPARATOR = '\n\n';

function utf8Bytes(text: string): number {
  return encoder.encode(text).length;
}

/**
 * Byte cost of the fixed prefix on the NORMALIZED inbound IR — the same shape
 * the encoders receive, so the measurement cannot describe a request the wires
 * never saw.
 *
 * Non-text content parts contribute nothing: every wire this gateway speaks
 * carries system blocks as text (their encoders refuse anything else), so
 * counting a part that never reaches a model would inflate the figure with
 * bytes no model pays for.
 */
export function prefixBytesOf(request: CanonicalRequest): PrefixBytes {
  const plan = planSystemPlacement(request.input);
  // The HEAD is the byte-stable prefix re-sent on every request. Instructions the
  // client scoped to one turn (`midConversation`) are neither stable nor part of
  // the head — they are measured by nothing, on purpose: folding them in made the
  // advisory grow with conversation length.
  const blocks = [request.instructions ?? ''];
  for (const item of plan.leading) {
    blocks.push(item.content.map((part) => (part.type === 'text' ? part.text : '')).join(BLOCK_SEPARATOR));
  }
  // Same join the encoders perform: blocks separated by a blank line. An empty
  // block contributes no text, but the separator arithmetic runs over the blocks
  // that are ACTUALLY emitted, so it counts what the wire counts.
  const emitted = blocks.filter(Boolean);
  const systemBytes = emitted.reduce(
    (sum, block, index) => sum + (index > 0 ? utf8Bytes(BLOCK_SEPARATOR) : 0) + utf8Bytes(block),
    0,
  );
  const toolsBytes = request.tools?.length ? utf8Bytes(JSON.stringify(request.tools)) : 0;
  return { systemBytes, toolsBytes };
}
