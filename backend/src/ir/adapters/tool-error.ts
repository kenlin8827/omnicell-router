/**
 * In-band tool-result error status and content degradation for wires whose
 * tool-result slot cannot carry the canonical shape.
 *
 * `ProtocolCapabilities.toolResultError` tiers how `tool_result.isError`
 * reaches the wire:
 *
 *  - `'field'`  — a lossless carrier field (Anthropic `is_error`); no marker.
 *  - `'inband'` — re-encoded INTO the rendered payload. Chat wires (openai-chat,
 *                 systemone, every plugin wire) prefix the joined tool text with
 *                 the marker below; Gemini renders an error-shaped
 *                 `functionResponse` (`{ error: <text> }`) that never lands in
 *                 the `{result:'ok'}` fallback of `wrapToolResponse`.
 *  - `'none'`   — no representation at all: the conversion gate refuses with
 *                 `tool_result_error`. No core wire is at this tier (Responses
 *                 moved to `'inband'`, ADR-0054 §1); it exists for a plugin wire
 *                 whose vendor truly has neither a field nor a convention.
 *
 * The same doctrine covers the tool-result CONTENT slot
 * (`ProtocolCapabilities.toolResultContent`): a wire whose tool-result slot is
 * text-only (`'text-only'`: chat `role:"tool"` content, Gemini
 * `functionResponse.response`) degrades EVERY non-text part in band to a
 * kind-named `[<kind> omitted]` placeholder instead of refusing. The 2026-12-15
 * production 400s came in on the ANTHROPIC protocol (a `/v1/messages`
 * `tool_result` carrying an image, routed to a text-only outbound wire): the
 * gate admitted the part wire-level while the chat encoder threw
 * `tool_result_content` ("Chat tool messages carry text only") — the exact
 * gate/encoder divergence ADR-0054 §4 names. The gate now admits non-text parts
 * on a text-only tool-result slot (any kind: image, file, audio, refusal,
 * extension) so the placeholder is the only outcome for the slot.
 *
 * The canonical IR is never mutated: the encoding exists only on the
 * southbound rendered wire (same policy as the plugin boundary's
 * `foldReasoningSummary`). Reverse adapters never read it, so a chat client
 * that echoes the marker still replays a plain successful result.
 * Single-sourced here — never inline the literals.
 */

import { resolveEffectiveCapabilities, type ModelCapabilityHints } from '../capabilities.js';
import type { CanonicalRequest, ContentPart } from '../types.js';

export const TOOL_RESULT_ERROR_MARKER = '[tool error] ';

/**
 * In-band placeholder for a NON-TEXT part inside `tool_result` content on a
 * wire whose tool-result slot is text-only. Names the part's own kind —
 * `[image omitted]` mirrors the snapshot trim's literal
 * (`snapshot/handoff/compress.ts`), and `[file omitted]` / `[audio omitted]` /
 * `[refusal omitted]` / `[extension omitted]` keep the count visible without
 * mislabeling a PDF as an image. Reverse adapters never read it.
 */
export function toolResultOmittedMarker(part: Exclude<ContentPart, { type: 'text' }>): string {
  return `[${part.type} omitted]`;
}

/**
 * Count the non-text `tool_result` parts the wire degrades in band: zero on a
 * wire whose tool-result slot is native, otherwise one per omitted part. The
 * trace reports this on `trace.request.degradedToolResultParts` (same doctrine
 * as ADR-0053's dropped cache controls) so a lossy degradation is visible to
 * the operator instead of vanishing inside an adapter.
 */
export function degradedToolResultParts(
  ir: CanonicalRequest,
  protocol: string,
  model?: ModelCapabilityHints,
): number {
  if (resolveEffectiveCapabilities(protocol, model).toolResultContent !== 'text-only') return 0;
  let count = 0;
  for (const item of ir.input) {
    if (item.type !== 'tool_result') continue;
    for (const part of item.content) {
      if (part.type !== 'text') count++;
    }
  }
  return count;
}
