/**
 * Single-sourced normalization and object-wire projection for canonical
 * `tool_call.arguments`.
 *
 * Canonical IR stores tool-call arguments as a `string` (matching OpenAI Chat
 * `function.arguments` and Responses `function_call.arguments` /
 * `custom_tool_call.input`). Two core wires — Anthropic Messages
 * (`tool_use.input`) and Google Gemini (`functionCall.args`) — require a JSON
 * object on the wire rather than an arbitrary string.
 *
 * The two directions have distinct contracts (ADR-0033 / ADR-0054 §4):
 *
 * - **Request direction (historical replay, southbound):**
 *   - Responses `custom_tool_call` carries freeform string `input`, never a
 *     JSON parameter table, so it always wraps as `{ input: raw }`.
 *   - Ordinary `function_call` items pass valid JSON objects through
 *     byte-identically (losslessly unwrapping double-encoded JSON objects and
 *     empty/`null` payloads) and deterministically wrap remaining malformed or
 *     non-object historical payloads as `{ raw }` so zero prompt bytes are lost
 *     and prefix-cache bytes stay stable.
 *
 * - **Response direction (fresh upstream call, northbound):**
 *   - `toolCallArgumentsForResponseObject` parses once and accepts plain
 *     objects, empty/`null` payloads, and losslessly unwrapped double-encoded
 *     JSON objects; malformed or non-object payloads fail with
 *     `IrUnsupportedError('tool_arguments', ...)` instead of fabricating
 *     executable parameters.
 *
 * Canonical IR is never mutated; wrappers exist only on rendered southbound
 * object-typed wires.
 */

import { IrUnsupportedError } from '../errors.js';
import type { ToolCallItem } from '../types.js';

export type ObjectArgumentsProtocol = 'anthropic-messages' | 'google-gemini';

type ParsedObjectResult =
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; reason: 'malformed' | 'non_object' };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseJsonObjectOnce(raw: unknown): ParsedObjectResult {
  if (isPlainObject(raw)) return { ok: true, value: raw };
  if (raw === undefined || raw === null) return { ok: true, value: {} };
  if (typeof raw !== 'string') return { ok: false, reason: 'non_object' };
  if (!raw.trim()) return { ok: true, value: {} };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, reason: 'malformed' };
  }
  if (parsed === null) return { ok: true, value: {} };
  if (isPlainObject(parsed)) return { ok: true, value: parsed };
  if (typeof parsed === 'string') {
    if (!parsed.trim()) return { ok: true, value: {} };
    try {
      const inner: unknown = JSON.parse(parsed);
      if (isPlainObject(inner)) return { ok: true, value: inner };
    } catch {
      // Inner string is not a JSON object; report non_object for the outer JSON string.
    }
  }
  return { ok: false, reason: 'non_object' };
}

/**
 * Normalize an inbound wire tool-arguments value into canonical IR `string`
 * form without double-encoding a string that was already serialized.
 */
export function normalizeToolArgumentsToString(raw: unknown): string {
  if (typeof raw === 'string') return raw;
  return JSON.stringify(raw ?? {});
}

/**
 * Extract initial tool-call arguments from a streaming opening block (such as
 * Anthropic `content_block_start`). An empty placeholder object `{}` (or empty
 * string / nullish value) returns `""` so subsequent `input_json_delta` frames
 * supply the payload; any non-empty object or string is preserved verbatim.
 */
export function initialStreamToolArguments(raw: unknown): string {
  if (typeof raw === 'string') return raw;
  if (raw && typeof raw === 'object' && Object.keys(raw).length > 0) {
    return JSON.stringify(raw);
  }
  return '';
}

/**
 * Project a historical `tool_call` item's arguments onto an object-typed
 * outbound wire (`anthropic-messages` `tool_use.input`, `google-gemini`
 * `functionCall.args`).
 */
export function toolCallArgumentsForRequestObject(
  item: Pick<ToolCallItem, 'arguments' | 'vendor'>,
): Record<string, unknown> {
  if (item.vendor?.['openai-responses']?.itemType === 'custom_tool_call') {
    return { input: normalizeToolArgumentsToString(item.arguments) };
  }
  const parsed = parseJsonObjectOnce(item.arguments);
  if (parsed.ok) return parsed.value;
  return { raw: normalizeToolArgumentsToString(item.arguments) };
}

/**
 * Strictly decode fresh upstream `tool_call` arguments for an object-typed
 * northbound surface (`anthropic-messages`, `google-gemini`).
 */
export function toolCallArgumentsForResponseObject(
  raw: unknown,
  protocol: ObjectArgumentsProtocol,
): Record<string, unknown> {
  const parsed = parseJsonObjectOnce(raw);
  if (parsed.ok) return parsed.value;
  if (protocol === 'google-gemini') {
    throw new IrUnsupportedError(
      'tool_arguments',
      'Gemini functionCall args require a JSON object string.',
      protocol,
    );
  }
  throw new IrUnsupportedError(
    'tool_arguments',
    parsed.reason === 'non_object'
      ? 'Anthropic tool_use input must be a JSON object.'
      : 'Cannot emit malformed tool-call arguments as an Anthropic tool_use block.',
    protocol,
  );
}
