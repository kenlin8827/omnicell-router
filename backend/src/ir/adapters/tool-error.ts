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
 * The canonical IR is never mutated: the encoding exists only on the
 * southbound rendered wire (same policy as the plugin boundary's
 * `foldReasoningSummary`). Reverse adapters never read it, so a chat client
 * that echoes the marker still replays a plain successful result.
 * Single-sourced here — never inline the literal.
 */
export const TOOL_RESULT_ERROR_MARKER = '[tool error] ';
