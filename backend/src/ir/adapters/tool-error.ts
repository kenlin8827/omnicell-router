/**
 * In-band tool-result error encoding for wires with no error-status field.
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
 * The same doctrine covers the tool-result CONTENT slot: the conversion gate
 * admits image parts on every media wire (`parts.image === true`), so a wire
 * whose tool-result slot is text-only degrades them in band
 * (`TOOL_RESULT_MEDIA_MARKER` below) instead of refusing — the 2026-12-15
 * workbuddy 400s ("Chat tool messages carry text only") were that refusal
 * reaching production, the exact gate/encoder divergence ADR-0054 §4 names.
 *
 * The canonical IR is never mutated: the encoding exists only on the
 * southbound rendered wire (same policy as the plugin boundary's
 * `foldReasoningSummary`). Reverse adapters never read it, so a chat client
 * that echoes the marker still replays a plain successful result.
 * Single-sourced here — never inline the literal.
 */

export const TOOL_RESULT_ERROR_MARKER = '[tool error] ';

/**
 * In-band placeholder for a NON-TEXT part inside `tool_result` content, on
 * wires whose tool-result slot carries text only (chat `role:"tool"` content,
 * Gemini `functionResponse`). Mirrors the §1 error marker and the snapshot
 * trim's `[image omitted]` (`snapshot/handoff/compress.ts`): the attachment
 * stays visible, the payload does not travel, and the call/result pair
 * survives. Reverse adapters never read it.
 */
export const TOOL_RESULT_MEDIA_MARKER = '[image omitted]';
