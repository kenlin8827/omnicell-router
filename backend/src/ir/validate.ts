import { capabilitiesFor, resolveEffectiveCapabilities, type ModelCapabilityHints, type ProtocolCapabilities } from './capabilities.js';
import { cacheTierFor, systemCacheMarkers, type CacheTier } from './cache-markers.js';
import { IrUnsupportedError } from './errors.js';
import { fileIssuerOf, foreignSignatureMessage, hasForeignSignature } from './signature-issuer.js';
import type {
  CacheBreakpoint,
  CanonicalRequest,
  CanonicalResponse,
  ContentPart,
  GenerationParams,
  InputItem,
  OutputItem,
  ProtocolId,
  StreamEvent,
  ToolChoice,
} from './types.js';

/** Request = southbound payload; response = northbound encoder. Same matrix,
 *  but a few carriers accept a field on one path only (Responses signatures). */
export type ValidationDirection = 'request' | 'response';

export interface RequestValidationOptions {
  /** Generic OpenAI wires deliberately strip foreign carrier cache extensions. */
  stripCarrierExtensions?: boolean;
  /** Optional model modality & compatibility hints for dual-axis capability gating. */
  model?: ModelCapabilityHints;
}

/** Default fix when a capability is simply missing on the dialed wire. */
const GENERIC_HINT = 'Omit this field or use a protocol that supports it';

/**
 * Client-visible unsupported_parameter body. One voice for the gate and adapters:
 * feature + dialed protocol + actionable hint. Dial context (model / protocols[])
 * is layered on by `withDialContext` in the registry.
 */
export function formatUnsupported(protocol: ProtocolId, feature: string, hint: string = GENERIC_HINT): string {
  const tip = hint.trim().replace(/\.$/, '');
  return `Unsupported on outbound protocol '${protocol}': ${feature}. ${tip}.`;
}

/** Carrier shape family. The chat family is the DEFAULT: the three typed
 *  carriers are named, and every other protocol id (systemone, an OCR-native
 *  wire, any plugin wire) exposes the chat shape. */
function isChatProtocol(protocol: ProtocolId): boolean {
  return protocol !== 'openai-responses' && protocol !== 'anthropic-messages' && protocol !== 'google-gemini';
}

function fail(protocol: ProtocolId, code: string, feature: string, hint: string = GENERIC_HINT): never {
  throw new IrUnsupportedError(code, formatUnsupported(protocol, feature, hint), protocol);
}

/**
 * Operator-facing copy when a wire rejects non-function tools.
 * OpenAI Platform Chat Completions added `type:"custom"` in 2025-08, but OCR's
 * `openai-chat` id is the *portable* Chat Completions contract used by Xiaomi /
 * DeepSeek / Kimi-style compat endpoints — those accept function tools, not
 * OpenAI's freeform/grammar custom dialect or Responses builtins.
 */
export function unsupportedToolKindMessage(
  protocol: ProtocolId,
  kind: string,
  forChoice: boolean,
): string {
  const feature = forChoice ? `Forcing a ${kind} tool (tool_choice)` : `${kind} tools`;
  const responsesHint =
    `Add 'openai-responses' to the model's protocols[] if the vendor can serve it, or use a model whose protocols admit ${kind} tools`;
  if (isChatProtocol(protocol) && (kind === 'custom' || kind === 'builtin')) {
    const chatHint =
      kind === 'custom'
        ? `Portable openai-chat carries function tools only; ${responsesHint}`
        : `Portable openai-chat cannot carry builtin/hosted tools; ${responsesHint}`;
    return formatUnsupported(protocol, feature, chatHint);
  }
  if (kind === 'custom' || kind === 'builtin') {
    return formatUnsupported(protocol, feature, responsesHint);
  }
  return formatUnsupported(protocol, feature);
}

/**
 * Layer dial facts onto a gate/adapter refusal so the client sees which model
 * and protocols[] were in play. Same code/protocol; message only.
 */
export function withDialContext(
  err: IrUnsupportedError,
  opts: { modelId: string; dialWire: string; protocols?: readonly string[] },
): IrUnsupportedError {
  if (err.message.startsWith('Request for model ')) return err;
  const list =
    opts.protocols && opts.protocols.length > 0
      ? opts.protocols.join(', ')
      : opts.dialWire;
  const message = `Request for model '${opts.modelId}' (declared protocols: ${list}): ${err.message}`;
  return new IrUnsupportedError(err.code, message, err.protocol ?? opts.dialWire);
}

function validateCache(
  cache: CacheBreakpoint,
  protocol: ProtocolId,
  tier: CacheTier,
  code: string,
  feature: string,
  strip: boolean,
  hint: string = GENERIC_HINT,
): void {
  if (strip) return;
  // A LIFETIME is refused first, at every tier. A ttl is not a boundary hint: it states how
  // long the prefix stays cached, and no tier makes dropping it free — `dropped` means the wire
  // caches the same prefix on its own, not that it keeps it for as long as the client asked
  // (Gemini's implicit cache lives minutes, not the 24h a `retention` window declares). Only a
  // carrier that renders the ttl field keeps it (Anthropic natively, chat as its carrier
  // extension); everything else must refuse rather than shorten the client's window (ADR-0053).
  const carriesTtl = protocol === 'anthropic-messages' || protocol === 'openai-chat';
  if (cache.ttl !== undefined && !cache.raw && !carriesTtl) {
    fail(
      protocol,
      'cache_ttl',
      'Per-breakpoint cache TTL',
      'This carrier has no per-breakpoint lifetime; Responses keeps it at request level (prompt_cache_retention)',
    );
  }
  // A breakpoint's `dropped` tier means the wire caches the same stable prefix on its
  // own, so the marker is a hint it satisfies without a field (ADR-0053). Only `none`
  // is a refusal.
  if (tier === 'dropped') return;
  if (tier === 'none') fail(protocol, code, feature, hint);
  // Responses breakpoints are opaque objects; Anthropic only accepts its own
  // typed cache_control marker. Replaying a foreign marker is not passthrough.
  if (protocol === 'anthropic-messages' && cache.raw && !cache.type) {
    fail(protocol, code, 'Foreign raw cache breakpoints', 'Use an Anthropic cache_control marker');
  }
  // On Responses a typed marker has exactly ONE meaning the carrier can express: Anthropic's
  // `ephemeral`, which becomes the explicit breakpoint object `{ mode: 'explicit' }` at the
  // same token boundary (ADR-0052). Any other kind has no target field. Chat keeps its
  // passthrough: a marker there is the host's own carrier extension, not a translation.
  if (protocol === 'openai-responses' && cache.type && !cache.raw && cache.type !== 'ephemeral') {
    fail(protocol, code, `Cache breakpoint kind '${cache.type}'`, 'Use an ephemeral cache_control marker');
  }
}

function validateDocumentCitations(part: ContentPart, protocol: ProtocolId): void {
  if (part.type !== 'file') return;
  if (protocol !== 'anthropic-messages' && part.vendor?.['anthropic-messages']?.citations !== undefined) {
    fail(protocol, 'document_citations', 'Anthropic document citation configuration');
  }
  if (part.source.kind === 'content') {
    for (const nested of part.source.parts) validateDocumentCitations(nested, protocol);
  }
}

/** Gemini functionResponse has a text response followed by media-only parts. */
function validateGeminiToolResultOrder(parts: readonly ContentPart[], protocol: ProtocolId): void {
  let sawMedia = false;
  const text = (): void => {
    if (sawMedia) fail(protocol, 'tool_result_order', 'Text following media in a Gemini tool result');
  };
  const visit = (part: ContentPart): void => {
    if (part.type === 'file' && part.source.kind === 'content') {
      if (part.context) text();
      for (const child of part.source.parts) visit(child);
    } else if (part.type === 'image' || part.type === 'file' || part.type === 'audio' || part.type === 'video') {
      if (part.type === 'file' && part.context) text();
      if (part.source.kind === 'id') text();
      else sawMedia = true;
    } else {
      text();
    }
  };
  for (const part of parts) visit(part);
}

function validatePart(
  part: ContentPart,
  protocol: ProtocolId,
  caps: ProtocolCapabilities,
  stripCarrierExtensions = false,
): void {
  validateDocumentCitations(part, protocol);
  if (part.type === 'extension') {
    if (part.protocol !== protocol) {
      fail(protocol, 'extension_part', `${part.protocol} extension content`, 'Keep same-carrier extensions only');
    }
    return;
  }
  // A document with `source.kind === 'content'` (Anthropic custom content doc)
  // expands deterministically into its nested parts on wires without a native
  // content-document wrapper (including portable Chat). Validate recursively.
  if (part.type === 'file' && part.source.kind === 'content') {
    if (part.cache) {
      validateCache(
        part.cache, protocol, cacheTierFor(caps, 'part_breakpoint'),
        'cache_part_breakpoint', 'Content cache breakpoints', stripCarrierExtensions,
      );
    }
    for (const nested of part.source.parts) {
      validatePart(nested, protocol, caps, stripCarrierExtensions);
    }
    return;
  }
  if (!caps.parts[part.type]) fail(protocol, `${part.type}_part`, `${part.type} content parts`);
  if ('cache' in part && part.cache) {
    validateCache(
      part.cache, protocol, cacheTierFor(caps, 'part_breakpoint'),
      'cache_part_breakpoint', 'Content cache breakpoints', stripCarrierExtensions,
    );
  }
  if ('source' in part) {
    const allowed = caps.sources[part.type] ?? [];
    if (!allowed.includes(part.source.kind)) {
      fail(protocol, `${part.type}_source`, `${part.source.kind} ${part.type} sources`);
    }
    if (part.source.kind === 'file' && part.source.issuer) {
      const targetIssuer = fileIssuerOf(protocol);
      if (targetIssuer !== undefined && part.source.issuer !== targetIssuer) {
        fail(
          protocol,
          'foreign_file_id',
          `${part.source.issuer} file_id references`,
          `Use a ${targetIssuer} file_id or inline base64/URL content`,
        );
      }
    }
  }
  if ((part.type === 'text' || part.type === 'image' || part.type === 'file' || part.type === 'audio' || part.type === 'video') && part.signature) {
    if (!caps.reasoningSignature) fail(protocol, 'content_signature', 'Signed content replay');
  }
  if (part.type === 'text' && part.annotations?.length && !caps.annotations) {
    fail(protocol, 'annotations', 'Text annotations');
  }
  if (part.type === 'text' && part.logprobs?.length && !caps.logprobs) {
    fail(protocol, 'logprobs', 'Token log probabilities on content');
  }
}

function validateToolChoice(choice: ToolChoice | undefined, protocol: ProtocolId, caps: ProtocolCapabilities): void {
  if (!choice) return;
  if (choice.type === 'custom' && !caps.toolKinds.custom) {
    throw new IrUnsupportedError('tool_choice', unsupportedToolKindMessage(protocol, 'custom', true), protocol);
  }
  if (choice.type === 'allowed' && !caps.allowedToolChoice) {
    fail(protocol, 'allowed_tools', 'allowed_tools tool_choice');
  }
}

/**
 * Fail-visible conversion gate. It is deliberately adapter-independent: every
 * southbound wire runs the SAME checks before it builds its payload, so adding
 * a new protocol cannot reintroduce silent field loss in a peripheral builder.
 */
function isPlainObj(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

/** True only when a Gemini speechConfig carries solely a prebuilt voice name
 *  that `ir.audioOutput.voice` represents losslessly on non-Gemini wires. */
function isLosslessAudioSpeechConfig(speechConfig: unknown): boolean {
  if (!isPlainObj(speechConfig)) return false;
  const topKeys = Object.keys(speechConfig);
  if (topKeys.length !== 1) return false;
  const voiceKey = topKeys[0]!;
  if (voiceKey !== 'voiceConfig' && voiceKey !== 'voice_config') return false;
  const voiceConfig = speechConfig[voiceKey];
  if (!isPlainObj(voiceConfig)) return false;
  const voiceKeys = Object.keys(voiceConfig);
  if (voiceKeys.length !== 1) return false;
  const prebuiltKey = voiceKeys[0]!;
  if (prebuiltKey !== 'prebuiltVoiceConfig' && prebuiltKey !== 'prebuilt_voice_config') return false;
  const prebuilt = voiceConfig[prebuiltKey];
  if (!isPlainObj(prebuilt)) return false;
  const prebuiltKeys = Object.keys(prebuilt);
  if (prebuiltKeys.length !== 1) return false;
  const nameKey = prebuiltKeys[0]!;
  if (nameKey !== 'voiceName' && nameKey !== 'voice_name') return false;
  return typeof prebuilt[nameKey] === 'string' && prebuilt[nameKey].length > 0;
}

export function assertCanonicalRequestSupported(
  ir: CanonicalRequest,
  protocol: ProtocolId,
  options: RequestValidationOptions = {},
): void {
  const caps = resolveEffectiveCapabilities(protocol, options.model);
  const strip = options.stripCarrierExtensions === true;
  if (protocol !== 'google-gemini') {
    const gemini = ir.vendor?.['google-gemini'];
    if (gemini?.safetySettings !== undefined) fail(protocol, 'safety_settings', 'Gemini safetySettings');
    // `includeThoughts` is output-shaping, never prompt content: the portable
    // projection drops it before this gate on foreign wires (ADR-0033). The
    // strict gate still refuses an unprojected request.
    if (gemini?.includeThoughts !== undefined) fail(protocol, 'include_thoughts', 'Gemini includeThoughts');
    if (gemini?.imageConfig !== undefined) fail(protocol, 'image_config', 'Gemini imageConfig');
    if (gemini?.speechConfig !== undefined && !isLosslessAudioSpeechConfig(gemini.speechConfig)) {
      fail(protocol, 'speech_config', 'Gemini speechConfig');
    }
  }
  if (ir.outputModalities?.length) {
    for (const modality of ir.outputModalities) {
      if (!caps.outputModalities[modality]) {
        fail(protocol, 'output_modality', `${modality} output modality`);
      }
    }
  }
  if (ir.audioOutput && !caps.outputModalities.audio) {
    fail(protocol, 'audio_output', 'Audio output configuration');
  }
  if (ir.responsesCompact && protocol !== 'openai-responses') {
    fail(protocol, 'responses_compact', 'Responses compact operation');
  }
  if (ir.contextManagement && protocol !== 'openai-responses') {
    fail(protocol, 'context_management', 'context_management (server-side compaction)');
  }
  for (const item of ir.input) validateItem(item, protocol, caps, strip, 'request');
  for (const tool of ir.tools ?? []) {
    if (tool.type === 'extension') {
      if (tool.protocol !== protocol) {
        fail(protocol, 'extension_tool', `${tool.protocol} tool definitions`, 'Keep same-carrier tools only');
      }
      continue;
    }
    if (!caps.toolKinds[tool.type]) {
      throw new IrUnsupportedError('tool_type', unsupportedToolKindMessage(protocol, tool.type, false), protocol);
    }
    if (tool.type === 'function' && tool.function.strict === true && !caps.toolStrict) {
      fail(protocol, 'tool_strict', 'Strict function schemas');
    }
    const cache = tool.type === 'function' ? tool.function.cache : tool.type === 'custom' ? tool.cache : undefined;
    if (cache) {
      validateCache(
        cache, protocol, cacheTierFor(caps, 'tool_breakpoint'),
        'cache_tool_breakpoint', 'Tool cache breakpoints', strip,
      );
    }
  }
  validateToolChoice(ir.toolChoice, protocol, caps);
  if (ir.parallelToolCalls === false && !caps.parallelToolCalls) {
    fail(protocol, 'parallel_tool_calls', 'Disabling parallel tool calls');
  }
  if (ir.text?.format && ir.text.format.type !== 'text' && !caps.responseFormat[ir.text.format.type]) {
    fail(protocol, 'response_format', `${ir.text.format.type} response format`);
  }
  if (ir.text?.format?.type === 'json_schema' && ir.text.format.strict === true && !caps.responseFormatStrict) {
    fail(protocol, 'response_format_strict', 'Strict json_schema response format');
  }
  if (ir.text?.verbosity && !caps.textVerbosity) fail(protocol, 'text_verbosity', 'text.verbosity');
  if (ir.reasoning?.budgetTokens !== undefined && !caps.reasoningBudget) {
    fail(protocol, 'reasoning_budget', 'Thinking-token budgets');
  }
  if (ir.reasoning?.summary && !caps.reasoningSummary) {
    fail(protocol, 'reasoning_summary', 'Reasoning summaries');
  }
  if (ir.n !== undefined && ir.n !== 1 && !caps.candidates) {
    fail(protocol, 'candidates', 'Multiple candidates (n > 1)');
  }
  if ((ir.logprobs === true || ir.topLogprobs !== undefined) && !caps.logprobs) {
    fail(protocol, 'logprobs', 'Log probabilities');
  }
  if (ir.logitBias !== undefined && !isChatProtocol(protocol)) {
    fail(protocol, 'logit_bias', 'Token logit bias');
  }
  if (ir.include !== undefined && protocol !== 'openai-responses') {
    fail(protocol, 'include', 'Responses include controls');
  }
  if (ir.store !== undefined || ir.previousResponseId || ir.conversation || ir.prompt) {
    if (!caps.stateful) fail(protocol, 'stateful_request', 'Server-side response state controls');
  }
  if (ir.background && !caps.background) fail(protocol, 'background', 'Background responses');
  if (ir.truncation === 'auto' && !caps.stateful) fail(protocol, 'truncation', 'Server-side truncation');
  if (ir.metadata && !caps.metadata) fail(protocol, 'metadata', 'Opaque request metadata');
  if (ir.serviceTier && !caps.serviceTier) fail(protocol, 'service_tier', 'Service tier selection');
  if (ir.safetyIdentifier && !caps.safetyIdentifier) {
    fail(protocol, 'safety_identifier', 'Safety identifiers');
  }
  if (ir.user && !caps.user) fail(protocol, 'user', 'End-user attribution');
  // streamOptions controls the northbound Chat encoder; it is not an upstream field.
  // A request-level hint is admitted where it is native OR declared droppable
  // (`cache.key` on a wire with no key-addressed cache, ADR-0053 amendment).
  // `key` is never subject to the carrier-extension strip, so that branch stays.
  for (const key of ['key', 'retention', 'options'] as const) {
    const val = ir.cache?.[key];
    if (val === undefined || (key === 'key' && val === '')) continue;
    if (cacheTierFor(caps, key) === 'none' && !(strip && key !== 'key')) {
      fail(protocol, `cache_${key}`, `cache.${key}`);
    }
  }
  // The system slot has a separate tier from item breakpoints.
  for (const marker of strip ? [] : systemCacheMarkers(ir)) {
    validateCache(
      marker,
      protocol,
      cacheTierFor(caps, 'system_breakpoint'),
      'cache_system_breakpoint',
      'Anthropic system cache breakpoints',
      strip,
    );
  }
  if (ir.reasoning?.include && protocol !== 'openai-responses') {
    fail(protocol, 'reasoning_include', 'Encrypted reasoning content');
  }
  for (const key of Object.keys(ir.generation ?? {}) as (keyof GenerationParams)[]) {
    if (ir.generation?.[key] !== undefined && !caps.generation[key]) {
      fail(protocol, `generation_${key}`, `generation.${key}`);
    }
  }
}

function validateItem(
  item: InputItem,
  protocol: ProtocolId,
  caps: ProtocolCapabilities,
  stripCarrierExtensions = false,
  direction: ValidationDirection = 'request',
): void {
  if (item.type === 'compaction') {
    // ADR-0050 §7: first-class compaction makes adapter switches a compile-time
    // obligation — every adapter that never renders it must reject it here, so
    // the opaque blob can never be silently dropped or mis-rendered. Only the
    // Responses carrier knows the format; crossing protocols is refused.
    if (protocol !== 'openai-responses') {
      fail(
        protocol,
        'input_item',
        'Responses context compaction items',
        'Compaction state cannot cross protocols; stay on Responses or drop the compaction',
      );
    }
    return;
  }
  if (item.type === 'extension') {
    if (item.protocol !== protocol) {
      fail(protocol, 'extension_item', `${item.protocol} extension items`, 'Keep same-carrier extensions only');
    }
    return;
  }
  if (item.type === 'item_reference') {
    if (!caps.itemReference) fail(protocol, 'item_reference', 'Stored item references');
    return;
  }
  if (item.type === 'reasoning') {
    if ((item.signature || item.encrypted) && !caps.reasoningSignature) {
      fail(protocol, 'reasoning_signature', 'Signed or encrypted reasoning replay');
    }
    // The stated issuer must be this carrier: opaque bytes verify only at the
    // backend that minted them. The field-name rules below catch the known
    // shape clashes; this one catches every stated mismatch (an Anthropic
    // thinking signature bound for Gemini, an OpenAI blob bound for Anthropic).
    if (direction === 'request' && hasForeignSignature(item, protocol)) {
      fail(protocol, 'reasoning_signature', 'Foreign reasoning signatures', foreignSignatureMessage(item, protocol));
    }
    // Responses replays `encrypted_content` on the request wire and may echo a
    // `signature` on northbound output, but a foreign signature has no request
    // field — reject here so the matrix matches `itemToWire`, not only the adapter.
    if (direction === 'request' && protocol === 'openai-responses' && item.signature) {
      fail(
        protocol,
        'reasoning_signature',
        'Foreign reasoning signatures',
        'Strip signatures before dialing Responses, or stay on the signing carrier',
      );
    }
    if (protocol === 'google-gemini' && item.encrypted) {
      fail(
        protocol,
        'reasoning_signature',
        'Encrypted OpenAI/Anthropic thought blobs',
        'Strip encrypted reasoning before dialing Gemini',
      );
    }
    if (item.summary?.length && !caps.reasoningSummary) {
      fail(protocol, 'reasoning_summary', 'Structured reasoning summaries');
    }
    return;
  }
  if (item.type === 'tool_call') {
    if (direction === 'request' && hasForeignSignature(item, protocol)) {
      fail(protocol, 'tool_call_signature', 'Foreign tool-call signatures', foreignSignatureMessage(item, protocol));
    }
    if (direction === 'request' && protocol === 'openai-responses' && item.signature) {
      fail(
        protocol,
        'tool_call_signature',
        'Foreign tool-call signatures',
        'Strip signatures before dialing Responses, or stay on the signing carrier',
      );
    }
    if (item.signature && !caps.toolCallSignature) {
      fail(protocol, 'tool_call_signature', 'Signed tool-call replay');
    }
    if (item.cache) {
      validateCache(
        item.cache, protocol, cacheTierFor(caps, 'item_breakpoint'),
        'cache_item_breakpoint', 'Item-level cache breakpoints', stripCarrierExtensions,
      );
    }
    return;
  }
  if (item.type === 'tool_result' && item.isError && caps.toolResultError === 'none') {
    fail(protocol, 'tool_result_error', 'Tool-result error markers');
  }
  if (item.type === 'tool_result' && protocol === 'google-gemini' && caps.toolResultContent === 'native') {
    validateGeminiToolResultOrder(item.content, protocol);
  }
  if ('cache' in item && item.cache) {
    validateCache(
      item.cache, protocol, cacheTierFor(caps, 'item_breakpoint'),
      'cache_item_breakpoint', 'Item-level cache breakpoints', stripCarrierExtensions,
    );
  }
  for (const part of item.content) {
    validateDocumentCitations(part, protocol);
    // ADR-0054 §4: on a text-only tool-result slot every non-text part has a
    // decided in-band representation (`[<kind> omitted]`, adapters/tool-error.ts),
    // so the wire-level part table (`parts` / `sources` / `extension`) must not
    // refuse it — the encoder replaces the whole part before rendering. The
    // carve-out is scoped to the tool_result slot: a plain message carrying a
    // file part on chat still refuses `file_part`.
    if (item.type === 'tool_result' && part.type !== 'text' && caps.toolResultContent === 'text-only') {
      if ('cache' in part && part.cache) {
        validateCache(
          part.cache, protocol, cacheTierFor(caps, 'part_breakpoint'),
          'cache_part_breakpoint', 'Content cache breakpoints', stripCarrierExtensions,
        );
      }
      continue;
    }
    // Fault tolerance on Gemini's native `functionResponse.parts` slot: refusal
    // and foreign extension parts are encoded in-band inside `functionResponse.response`
    // text rather than aborting the whole agent loop.
    if (
      item.type === 'tool_result' &&
      caps.toolResultContent === 'native' &&
      protocol === 'google-gemini' &&
      (part.type === 'refusal' || (part.type === 'extension' && part.protocol !== protocol))
    ) {
      continue;
    }
    validatePart(part, protocol, caps, stripCarrierExtensions);
  }
}

function isResponsesImageGenerationCall(item: OutputItem): boolean {
  if (item.type !== 'extension' || item.protocol !== 'openai-responses') return false;
  const payload = item.payload as Record<string, unknown> | null | undefined;
  return Boolean(
    payload &&
    typeof payload === 'object' &&
    payload.type === 'image_generation_call' &&
    (payload.result === undefined || payload.result === null || typeof payload.result === 'string'),
  );
}

function validateOutputPart(part: ContentPart, protocol: ProtocolId, caps: ProtocolCapabilities): void {
  if (part.type !== 'extension' && !caps.outputParts[part.type]) {
    if (!caps.parts[part.type]) fail(protocol, `${part.type}_part`, `${part.type} content parts`);
    fail(protocol, 'output_part', `${part.type} output content`);
  }
  if (part.type === 'extension') {
    if (part.protocol !== protocol) {
      fail(protocol, 'extension_part', `${part.protocol} extension content`, 'Keep same-carrier extensions only');
    }
    return;
  }
  if ('signature' in part && part.signature && !caps.reasoningSignature) {
    fail(protocol, 'content_signature', 'Signed content replay');
  }
  if (part.type !== 'text') return;
  if (part.annotations?.length && !caps.annotations) {
    fail(protocol, 'annotations', 'Text annotations');
  }
  if (part.logprobs?.length && !caps.logprobs) {
    fail(protocol, 'logprobs', 'Token log probabilities on content');
  }
  for (const annotation of part.annotations ?? []) {
    if (annotation.type === 'extension' && annotation.protocol !== protocol) {
      fail(protocol, 'annotation', `${annotation.protocol} annotations`);
    }
    if (protocol === 'anthropic-messages' && (annotation.type !== 'extension' || annotation.protocol !== protocol)) {
      fail(
        protocol,
        'annotation',
        'Non-native annotations',
        'Anthropic output requires carrier-native citation payloads',
      );
    }
  }
  // Chat logprobs have a token-aligned stream shape that this output adapter
  // does not synthesize from Responses-span data. Reject instead of dropping.
  if (isChatProtocol(protocol) && part.logprobs?.length) {
    fail(protocol, 'output_logprobs', 'Responses token log probabilities on Chat output');
  }
}

function validateOutputItem(item: OutputItem, protocol: ProtocolId, caps: ProtocolCapabilities): void {
  if (protocol === 'google-gemini' && caps.outputParts.image && isResponsesImageGenerationCall(item)) {
    return;
  }
  if (item.type === 'message') {
    for (const part of item.content) validateOutputPart(part, protocol, caps);
    return;
  }
  validateItem(item, protocol, caps, false, 'response');
}

/** Validate every candidate before a buffered northbound encoder emits anything. */
export function assertCanonicalResponseSupported(response: CanonicalResponse, protocol: ProtocolId): void {
  const caps = capabilitiesFor(protocol);
  const candidates = response.candidates?.length ? response.candidates : [{
    index: 0, status: response.status, ...(response.reason ? { reason: response.reason } : {}), output: response.output,
  }];
  if (candidates.length > 1 && !caps.candidates) {
    fail(protocol, 'candidates', 'Multiple candidates');
  }
  for (const candidate of candidates) {
    for (const item of candidate.output) validateOutputItem(item, protocol, caps);
  }
}

/** Apply the same output contract to incremental events, before any wire delta. */
export function assertCanonicalStreamEventSupported(event: StreamEvent, protocol: ProtocolId): void {
  const caps = capabilitiesFor(protocol);
  if ((event.candidateIndex ?? 0) !== 0 && !caps.candidates) {
    fail(protocol, 'candidates', 'Streaming multiple candidates');
  }
  if (event.type === 'response.output_item.added' || event.type === 'response.output_item.done') {
    validateOutputItem(event.item, protocol, caps);
    return;
  }
  if (event.type === 'response.content_part.added' || event.type === 'response.content_part.done') {
    validateOutputPart(event.part, protocol, caps);
    return;
  }
  if (event.type === 'response.output_text.annotation.added') {
    validateOutputPart({ type: 'text', text: '', annotations: [event.annotation] }, protocol, caps);
    return;
  }
  if (event.type === 'response.output_text.done' && event.annotations?.length) {
    validateOutputPart({ type: 'text', text: event.text, annotations: event.annotations }, protocol, caps);
    return;
  }
  if (event.type === 'response.audio.delta' && !caps.outputParts.audio) {
    fail(protocol, 'output_part', 'Streaming audio output content');
    return;
  }
  if ((event.type === 'response.refusal.delta' || event.type === 'response.refusal.done') && !caps.parts.refusal) {
    fail(protocol, 'refusal_part', 'Streaming refusal content');
    return;
  }
  if (event.type.startsWith('response.reasoning_summary') && !caps.reasoningSummary) {
    fail(protocol, 'reasoning_summary', 'Streaming structured reasoning summaries');
  }
}
