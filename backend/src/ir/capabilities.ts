import type { GenerationParams, ProtocolId } from './types.js';
import type { ModelCompatibility, ModelModalities } from '../config/types.js';

export type PartKind = 'text' | 'image' | 'file' | 'audio' | 'video' | 'refusal';
export type SourceKind = 'url' | 'base64' | 'file' | 'content' | 'id';
export type OutputModality = 'text' | 'image' | 'audio';
export type ResponseFormatKind = 'json_object' | 'json_schema';
// `system_breakpoint` is the client's marker on the system prompt as a whole (Anthropic's
// `system[].cache_control`). It rides no part and no item: a carrier either has a slot for it
// or drops it, which is why it is its own kind instead of reusing `item_breakpoint`
// (ADR-0052 / ADR-0053).
export type CacheKind =
  | 'key' | 'retention' | 'options'
  | 'system_breakpoint' | 'part_breakpoint' | 'tool_breakpoint' | 'item_breakpoint';
export type ToolKind = 'function' | 'custom' | 'builtin';
export type GenerationKind = keyof GenerationParams;

/** Declarative, executable contract of one southbound protocol adapter. */
export interface ProtocolCapabilities {
  parts: Readonly<Partial<Record<PartKind, true>>>;
  /** Content part kinds the outbound RESPONSE wire (buffered + streaming) can natively carry. */
  outputParts: Readonly<Partial<Record<PartKind, true>>>;
  /** Output modalities the protocol request schema can request (`modalities` / `responseModalities`). */
  outputModalities: Readonly<Partial<Record<OutputModality, true>>>;
  sources: Readonly<Partial<Record<PartKind, readonly SourceKind[]>>>;
  toolKinds: Readonly<Partial<Record<ToolKind, true>>>;
  /**
   * Signed/encrypted reasoning and content signatures the carrier can replay.
   * Responses is asymmetric: request path rejects foreign `signature` (gate +
   * adapter) but still replays `encrypted` and may echo `signature` northbound.
   */
  reasoningSignature: boolean;
  reasoningBudget: boolean;
  reasoningSummary: boolean;
  responseFormat: Readonly<Partial<Record<ResponseFormatKind, true>>>;
  /**
   * How a tool_result's error status reaches the wire.
   * 'field'  — a lossless carrier field (Anthropic `is_error`);
   * 'inband' — re-encoded into the rendered payload (Chat text prefix, Gemini
   *            `error` key; see ir/adapters/tool-error.ts);
   * 'none'   — no representation at all: the gate refuses (`tool_result_error`).
   *            No CORE wire is at this tier: Responses re-encodes in band after
   *            ADR-0054 §1 retired the refusal, so it survives only as a tier a
   *            plugin wire may declare.
   */
  toolResultError: 'field' | 'inband' | 'none';
  /**
   * What a `tool_result`'s CONTENT slot can carry.
   * 'native'    — the wire's tool-result carrier accepts non-text content parts
   *               (Anthropic `tool_result` blocks, Responses `function_call_output`
   *               parts).
   * 'text-only' — the slot carries text only (chat `role:"tool"` message text,
   *               Gemini `functionResponse.response`), so non-text parts degrade
   *               in band to a `[<kind> omitted]` placeholder
   *               (ir/adapters/tool-error.ts) instead of failing the request
   *               (ADR-0054 §4 amendment). The gate ADMITS every non-text part
   *               inside a `tool_result` on this slot, regardless of the
   *               wire-level `parts`/`sources` table, because the encoder
   *               replaces the part wholesale; a plain message part keeps the
   *               wire-level checks.
   */
  toolResultContent: 'native' | 'text-only';
  /**
   * Whether this wire can carry an instruction AFTER the first user turn at the position
   * the client sent it — the vendor name for the feature is a MID-CONVERSATION SYSTEM
   * TURN (Anthropic beta `mid-conversation-system-2026-04-07`; the fallback is folding it
   * into the prompt-level `system` / `instructions` / `systemInstruction` field).
   * true  — Chat (a `system` message at any index), Messages (a standalone `system`
   *         turn between turns) and Responses (an `input` message item whose role is
   *         `system` / `developer` at its own index — the carrier already emits one
   *         whenever a cache breakpoint must ride the item);
   * false — Gemini's `systemInstruction` is ONE prompt-level field and no per-turn slot, so
   *         the fold is the only mapping. That is a documented degradation, never a silent
   *         drop; an expired `clear_at` instruction is still withheld.
   * `compatibility.foldMidConversationSystem` overrides this to the fold for a host that
   * rejects a mid-list system message even though the wire can carry one.
   */
  midConversationSystem: boolean;
  textVerbosity: boolean;
  toolStrict: boolean;
  /** `text.format.strict` on a json_schema response format. */
  responseFormatStrict: boolean;
  /** Replayable opaque signature on a tool call (Gemini `thoughtSignature`). */
  toolCallSignature: boolean;
  parallelToolCalls: boolean;
  allowedToolChoice: boolean;
  cache: Readonly<Partial<Record<CacheKind, true>>>;
  /**
   * Request-level hints this wire DROPS deliberately because it has no target
   * slot for them (ADR-0053). Two cases are free drops, and only these:
   *  - a breakpoint on a wire that caches the whole stable prefix on its own —
   *    the marker is redundant, and the wire is prefix-stable;
   *  - a request-level `key` on a wire with no key-addressed cache — the hint
   *    cannot steer any cache entry there.
   * Declaring a kind here is a claim that dropping it costs no bytes, no
   * position and no reachable cache entry. `cache` still wins where both are
   * declared; a kind in NEITHER stays a gate refusal, because the client paid
   * for caching this wire cannot provide. A lifetime (`retention` / `ttl`) is
   * never droppable: shortening a paid cache is a cost in time, not a hint.
   * The count of dropped controls rides the trace so a silent drop never
   * happens; see ir/cache-markers.ts.
   */
  cacheDroppable?: Readonly<Partial<Record<CacheKind, true>>>;
  annotations: boolean;
  logprobs: boolean;
  candidates: boolean;
  itemReference: boolean;
  stateful: boolean;
  background: boolean;
  generation: Readonly<Partial<Record<GenerationKind, true>>>;
  metadata: boolean;
  serviceTier: boolean;
  safetyIdentifier: boolean;
  user: boolean;
  streamOptions: boolean;
  nativeStreaming: boolean;
}

const CHAT_GENERATION: Readonly<Partial<Record<GenerationKind, true>>> = {
  temperature: true,
  topP: true,
  maxOutputTokens: true,
  stop: true,
  seed: true,
  presencePenalty: true,
  frequencyPenalty: true,
};

const OPENAI_CHAT: ProtocolCapabilities = {
  parts: { text: true, image: true, refusal: true },
  outputParts: { text: true, refusal: true, audio: true },
  outputModalities: { text: true, audio: true },
  sources: { image: ['url', 'base64'], audio: ['base64', 'id'] },
  // function only: this id is the portable OpenAI-compatible Chat contract.
  // OpenAI Platform's 2025-08 Chat `custom` tools stay off the global matrix —
  // most compat upstreams reject them; enabling here would forward OpenAI-only
  // payloads to Xiaomi/DeepSeek/Kimi-style endpoints. Responses keeps custom/builtin.
  toolKinds: { function: true },
  reasoningSignature: false,
  // The orchestrator translates a budget to reasoning_effort before this wire.
  reasoningBudget: true,
  reasoningSummary: false,
  responseFormat: { json_object: true, json_schema: true },
  textVerbosity: false,
  toolStrict: true,
  responseFormatStrict: true,
  toolCallSignature: false,
  parallelToolCalls: true,
  allowedToolChoice: false,
  // Chat adapters can carry Anthropic/Responses cache extensions explicitly;
  // generic upstreams opt into the request gate's strip policy instead. The system
  // prompt is a merged `system` message here, which has a `cache_control` slot, so
  // `system_breakpoint` is a native placement on this wire.
  cache: { key: true, system_breakpoint: true, part_breakpoint: true, tool_breakpoint: true, item_breakpoint: true },
  annotations: false,
  logprobs: true,
  candidates: true,
  itemReference: false,
  stateful: false,
  background: false,
  generation: CHAT_GENERATION,
  metadata: true,
  serviceTier: true,
  safetyIdentifier: true,
  user: true,
  streamOptions: true,
  toolResultError: 'inband',
  // `role:"tool"` message content is text only; non-text parts degrade in band.
  toolResultContent: 'text-only',
  midConversationSystem: true,
  nativeStreaming: true,
};

const OPENAI_RESPONSES: ProtocolCapabilities = {
  parts: { text: true, image: true, file: true, refusal: true },
  outputParts: { text: true, refusal: true, image: true },
  outputModalities: { text: true, image: true },
  sources: {
    image: ['url', 'base64', 'file'],
    file: ['url', 'base64', 'file', 'content'],
    audio: ['base64', 'url', 'file'],
  },
  toolKinds: { function: true, custom: true, builtin: true },
  reasoningSignature: true,
  reasoningBudget: true,
  reasoningSummary: true,
  // No `is_error` field exists on this wire, so the status rides the rendered
  // output as the shared `[tool error] ` marker (adapters/tool-error.ts) — the
  // same in-band tier the chat wires use, not a refusal (ADR-0054 §1).
  toolResultError: 'inband',
  // `function_call_output.output` carries input_text/input_image/input_file parts.
  toolResultContent: 'native',
  responseFormat: { json_object: true, json_schema: true },
  textVerbosity: true,
  toolStrict: true,
  responseFormatStrict: true,
  toolCallSignature: false,
  parallelToolCalls: true,
  allowedToolChoice: true,
  // `item_breakpoint` is true because an item-level marker IS expressible: it rides the
  // wire item that ENDS at the declared boundary (`function_call`, `function_call_output`,
  // `message`), which is the exact token position the client marked (ADR-0052).
  cache: { key: true, retention: true, options: true, part_breakpoint: true, item_breakpoint: true },
  // Two breakpoint kinds have no carrier item to ride: a marker ON A TOOL DEFINITION
  // (ADR-0052 places item markers on the item that ENDS at the boundary; a tool definition
  // precedes the conversation) and a marker ON THE SYSTEM PROMPT (`instructions` is a plain
  // string with no breakpoint slot, and the adapter folds the marked system block into it).
  // Responses caches the stable prefix automatically, so both declared boundaries are
  // satisfied without a marker — dropped and COUNTED, never silently discarded.
  cacheDroppable: { system_breakpoint: true, tool_breakpoint: true },
  annotations: true,
  logprobs: true,
  candidates: false,
  itemReference: true,
  stateful: true,
  background: true,
  generation: { temperature: true, topP: true, maxOutputTokens: true },
  metadata: true,
  serviceTier: true,
  safetyIdentifier: true,
  user: true,
  streamOptions: false,
  // A `system` / `developer` message ITEM inside `input`, at the index the client sent it.
  // Top-level `instructions` is the leading prompt slot, not the only slot.
  midConversationSystem: true,
  nativeStreaming: true,
};

const ANTHROPIC: ProtocolCapabilities = {
  parts: { text: true, image: true, file: true },
  outputParts: { text: true },
  outputModalities: { text: true },
  sources: { image: ['url', 'base64', 'file'], file: ['url', 'base64', 'file', 'content'] },
  toolKinds: { function: true },
  reasoningSignature: true,
  reasoningBudget: true,
  reasoningSummary: false,
  toolResultError: 'field',
  // `tool_result` content blocks carry text/image/document natively.
  toolResultContent: 'native',
  midConversationSystem: true,
  responseFormat: { json_schema: true },
  textVerbosity: false,
  toolStrict: true,
  responseFormatStrict: true,
  toolCallSignature: false,
  parallelToolCalls: true,
  allowedToolChoice: false,
  // Anthropic renders the system-prompt marker natively (`system[].cache_control`),
  // so the breakpoint kind it rides is declared, not dropped (ADR-0052).
  cache: { system_breakpoint: true, part_breakpoint: true, tool_breakpoint: true, item_breakpoint: true },
  // Anthropic caches prefixes through explicit `cache_control` breakpoints, not a
  // request-level key-addressed cache: an inbound OpenAI `prompt_cache_key` has no
  // slot here and steers nothing, so it is dropped and counted (ADR-0053
  // amendment). Retention stays refused: a lifetime is not a hint.
  cacheDroppable: { key: true },
  annotations: true,
  logprobs: false,
  candidates: false,
  itemReference: false,
  stateful: false,
  background: false,
  generation: { temperature: true, topP: true, topK: true, maxOutputTokens: true, stop: true },
  metadata: false,
  serviceTier: false,
  safetyIdentifier: false,
  user: true,
  streamOptions: false,
  nativeStreaming: true,
};

const GOOGLE: ProtocolCapabilities = {
  parts: { text: true, image: true, file: true, audio: true, video: true },
  outputParts: { text: true, image: true, file: true, audio: true },
  outputModalities: { text: true, image: true, audio: true },
  sources: {
    image: ['url', 'base64', 'file'],
    file: ['url', 'base64', 'file', 'content'],
    audio: ['url', 'base64', 'file'],
    video: ['url', 'base64', 'file'],
  },
  toolKinds: { function: true },
  reasoningSignature: true,
  reasoningBudget: true,
  reasoningSummary: false,
  toolResultError: 'inband',
  // `functionResponse.response` is a text/JSON Struct; non-text parts degrade in band.
  toolResultContent: 'text-only',
  responseFormat: { json_object: true, json_schema: true },
  textVerbosity: false,
  toolStrict: false,
  responseFormatStrict: false,
  toolCallSignature: true,
  parallelToolCalls: false,
  allowedToolChoice: true,
  // Gemini has no request-level marker field at all; it caches the longest stable
  // prefix implicitly and reports the hits as `cachedContentTokenCount`, which the
  // usage mapping already forwards (AGENTS.md cache-integrity gate). Breakpoints
  // and a request-level cache key are therefore dropped rather than refused:
  // breakpoints are satisfied by the implicit prefix cache, and a key has no
  // key-addressed cache slot here to steer, so refusing either would cost the
  // client the whole request to protect a hint the wire cannot use anyway.
  //
  // The breakpoint kinds are ONE decision: `system`/`part`/`item`/`tool` breakpoints
  // are pure boundary hints, so dropping a subset would make admission depend on
  // WHERE the marker landed — the position-dependent refusal ADR-0051 forbids.
  //
  // A LIFETIME is not in that set. `retention` (and a per-marker `ttl`) states how long
  // the prefix stays cached, and Gemini's implicit cache has its own lifetime measured in
  // minutes — dropping a declared 24h window silently shortens it. Dropping a lifetime
  // buys a fraction of a cached bill and risks the whole one, so it is refused (ADR-0053).
  cache: {},
  cacheDroppable: {
    key: true,
    system_breakpoint: true,
    part_breakpoint: true,
    tool_breakpoint: true,
    item_breakpoint: true,
  },
  // Grounding metadata and token probabilities need carrier-native mappings;
  // do not advertise them while the adapter cannot preserve their semantics.
  annotations: false,
  logprobs: false,
  candidates: true,
  itemReference: false,
  stateful: false,
  background: false,
  // Gemini honors topK; keep it off the shared chat generation table so
  // openai-chat upstreams still reject it fail-visibly.
  generation: { ...CHAT_GENERATION, topK: true },
  metadata: false,
  serviceTier: false,
  safetyIdentifier: false,
  user: false,
  streamOptions: false,
  // ONE prompt-level `systemInstruction` field: no slot for a later instruction.
  midConversationSystem: false,
  nativeStreaming: true,
};

/** Plugin-native wires currently expose the chat-compatible executor contract. */
const PLUGIN_CHAT: ProtocolCapabilities = OPENAI_CHAT;

export interface ModelCapabilityHints {
  modalities?: ModelModalities;
  compatibility?: ModelCompatibility;
  toolCall?: boolean;
  structuredOutput?: boolean;
}

/**
 * Dual-axis capability resolver: `ProtocolCapabilities(wire) ∩ ModelCapabilities(model)`.
 * When `model` is absent (e.g. un-modeled census / unit tests), returns the
 * conservative baseline protocol contract unchanged.
 */
export function resolveEffectiveCapabilities(
  protocol: ProtocolId,
  model?: ModelCapabilityHints,
): ProtocolCapabilities {
  const base = capabilitiesFor(protocol);
  if (
    !model ||
    (!model.modalities &&
      !model.compatibility &&
      model.toolCall === undefined &&
      model.structuredOutput === undefined)
  ) {
    return base;
  }

  const parts: Partial<Record<PartKind, true>> = { ...base.parts };
  const sources: Partial<Record<PartKind, readonly SourceKind[]>> = { ...base.sources };
  const outputModalities: Partial<Record<OutputModality, true>> = { ...base.outputModalities };
  let toolResultContent = base.toolResultContent;

  const inputMods = model.modalities?.input;
  const outputMods = model.modalities?.output;
  const compat = model.compatibility;

  // Unlocks: protocol schema supports the feature, model explicitly enables it.
  if (protocol === 'openai-chat') {
    const fileOn = compat?.chatFileInput === true
      || (compat?.chatFileInput !== false && inputMods?.includes('pdf') === true);
    if (fileOn) {
      parts.file = true;
      sources.file = ['base64', 'file', 'content'];
    }
    const audioInOn = compat?.chatAudioInput === true
      || (compat?.chatAudioInput !== false && inputMods?.includes('audio') === true);
    if (audioInOn) {
      parts.audio = true;
      sources.audio = ['base64', 'id'];
    }
    if (compat?.chatAudioOutput === false) {
      delete outputModalities.audio;
    }
  } else if (protocol === 'openai-responses') {
    if (inputMods?.includes('audio') === true) {
      parts.audio = true;
    }
  } else if (protocol === 'google-gemini') {
    if (compat?.multimodalToolResult === true) {
      toolResultContent = 'native';
    }
  }

  // Model input modality restrictions (when the model explicitly declares input[]).
  if (Array.isArray(inputMods) && inputMods.length > 0) {
    if (!inputMods.includes('image')) delete parts.image;
    if (!inputMods.includes('pdf') && compat?.chatFileInput !== true) delete parts.file;
    if (!inputMods.includes('audio') && compat?.chatAudioInput !== true) delete parts.audio;
    if (!inputMods.includes('video')) delete parts.video;
  }

  // Model output modality restrictions (when the model explicitly declares output[]).
  if (Array.isArray(outputMods) && outputMods.length > 0) {
    if (!outputMods.includes('image')) delete outputModalities.image;
    if (!outputMods.includes('audio') && compat?.chatAudioOutput !== true) delete outputModalities.audio;
  }

  return {
    ...base,
    parts,
    sources,
    outputModalities,
    toolResultContent,
    ...(model.toolCall === false ? { toolKinds: {} } : {}),
    ...(model.structuredOutput === false ? { responseFormat: {} } : {}),
  };
}

export function capabilitiesFor(protocol: ProtocolId): ProtocolCapabilities {
  switch (protocol) {
    case 'openai-chat':
      return OPENAI_CHAT;
    case 'openai-responses':
      return OPENAI_RESPONSES;
    case 'anthropic-messages':
      return ANTHROPIC;
    case 'google-gemini':
      return GOOGLE;
    case 'systemone':
      return PLUGIN_CHAT;
    default:
      // Every non-core protocol is a PLUGIN wire: the plugin owns the transport
      // and the core only knows the chat carrier shape it exposes. Naming the
      // vendors here would leave the next plugin wire without capabilities.
      return PLUGIN_CHAT;
  }
}
