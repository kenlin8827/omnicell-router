import type {
  ChatCompletionRequest,
  ChatCompletionResponse,
  ChatMessage,
  ChatMessageContentPart,
  Tool as ChatTool,
} from '../../types/openai.js';
import { TOOL_RESULT_ERROR_MARKER, toolResultOmittedMarker } from './tool-error.js';
import { normalizeToolArgumentsToString } from './tool-arguments.js';
import { canonicalJsonSchema, wireSchemaFor } from '../schema-dialect.js';
import { IrUnsupportedError } from '../errors.js';
import type { ModelCapabilityHints } from '../capabilities.js';
import { audioFormatFromMime, documentContextText, parseBareBase64Payload, parseBase64DataUrl } from '../media.js';
import { openCodeBalanceCost } from './opencode-cost.js';
import { upstreamToolCallId, projectCarrierCallId } from '../tool-identity.js';
import { planSystemPlacement, systemItemCache, systemItemText, systemPlacementFor } from '../system-placement.js';
import {
  assertCanonicalRequestSupported,
  assertCanonicalResponseSupported,
  unsupportedToolKindMessage,
} from '../validate.js';
import type {
  CacheBreakpoint,
  CanonicalCandidate,
  CanonicalRequest,
  CanonicalResponse,
  ContentPart,
  GenerationParams,
  InputItem,
  OutputItem,
  TextConfig,
  ToolDef,
  Usage,
} from '../types.js';

/** Options for the legacy execution bridge and the OpenAI-chat southbound wire. */
export interface ChatAdapterOptions {
  /** Keep Anthropic/Responses-only cache markers. Generic chat wires disable this. */
  carrierExtensions?: boolean;
  /** Optional model modality & compatibility hints for dual-axis capability gating. */
  model?: ModelCapabilityHints;
  /**
   * How this upstream expresses "don't think" / a thinking level. When set, a
   * `reasoning_effort` value is TRANSLATED into the declared request field
   * instead of being emitted as `reasoning_effort` — the fix for a
   * DeepSeek/Qwen/Kimi host that reads `enable_thinking` / `thinking.type` and
   * would otherwise ignore or 400 the OpenAI spelling.
   */
  compatibility?: {
    reasoningField?: string;
    suppressReasoningEffort?: boolean;
    /**
     * Restore the legacy single-message fold for a host that rejects a `system`
     * message anywhere but index 0. Default false: an instruction the client sent
     * after the first user turn stays at that position, because relocating it above
     * the history it qualifies changes the prompt the model is told to obey.
     */
    foldMidConversationSystem?: boolean;
  };
}

function unsupported(code: string, message: string): never {
  throw new IrUnsupportedError(code, message, 'openai-chat');
}

function cacheOf(raw: unknown, prompt?: Record<string, unknown>): CacheBreakpoint | undefined {
  const out: CacheBreakpoint = {};
  if (raw && typeof raw === 'object') {
    const rec = raw as Record<string, unknown>;
    if (typeof rec.type === 'string') out.type = rec.type;
    if (typeof rec.ttl === 'string') out.ttl = rec.ttl;
    else if (!prompt && typeof rec.type !== 'string') out.raw = rec;
  }
  // Responses `prompt_cache_breakpoint` owns `raw` when both spellings are present.
  if (prompt) out.raw = prompt;
  return out.type || out.ttl || out.raw ? out : undefined;
}

function cacheControlOf(cache: CacheBreakpoint): Record<string, unknown> {
  // `raw` is the Responses breakpoint when a part carries both spellings.
  // Never leak that object into Anthropic's cache_control marker.
  if (cache.type) return { type: cache.type, ...(cache.ttl ? { ttl: cache.ttl } : {}) };
  return cache.raw ?? {};
}

export function partsFromChat(content: ChatMessage['content'] | null): ContentPart[] {
  if (content === null || content === undefined) return [];
  if (typeof content === 'string') return content ? [{ type: 'text', text: content }] : [];
  return content.map((p): ContentPart => {
    const cache = cacheOf(p.cache_control, p.prompt_cache_breakpoint);
    if (p.type === 'text') {
      return {
        type: 'text',
        text: p.text ?? '',
        ...(cache ? { cache } : {}),
      };
    }
    if (p.type === 'image_url') {
      const rawUrl = typeof p.image_url === 'string' ? p.image_url : p.image_url?.url;
      const detail = typeof p.image_url === 'object' && p.image_url !== null ? p.image_url.detail : undefined;
      if (typeof rawUrl === 'string' && rawUrl) {
        const inline = parseBase64DataUrl(rawUrl);
        return {
          type: 'image',
          source: inline
            ? { kind: 'base64', mediaType: inline.mediaType, data: inline.data }
            : { kind: 'url', url: rawUrl },
          ...(detail ? { detail } : {}),
          ...(cache ? { cache } : {}),
        };
      }
      return unsupported('content_part', 'Invalid chat image_url part: requires a non-empty url.');
    }
    if (p.type === 'file' && p.file && typeof p.file === 'object') {
      const filename = typeof p.file.filename === 'string' ? p.file.filename : undefined;
      const common = {
        ...(filename ? { filename } : {}),
        ...(cache ? { cache } : {}),
      };
      if (typeof p.file.file_id === 'string' && p.file.file_id) {
        return { type: 'file', source: { kind: 'file', fileId: p.file.file_id, issuer: 'openai' }, ...common };
      }
      if (typeof p.file.file_data === 'string' && p.file.file_data) {
        const parsed = parseBase64DataUrl(p.file.file_data) ?? parseBareBase64Payload(p.file.file_data, filename);
        if (parsed) {
          return {
            type: 'file',
            source: { kind: 'base64', mediaType: parsed.mediaType, data: parsed.data },
            ...common,
          };
        }
      }
      return unsupported('content_part', 'Invalid chat file part: requires file_id or base64 file_data.');
    }
    if (p.type === 'input_audio' && p.input_audio && typeof p.input_audio === 'object') {
      const data = typeof p.input_audio.data === 'string' ? p.input_audio.data.replace(/\s+/g, '') : '';
      const format = typeof p.input_audio.format === 'string' ? p.input_audio.format.trim().toLowerCase() : '';
      if (data && format) {
        const mediaType = format.includes('/') ? format : `audio/${format}`;
        return {
          type: 'audio',
          source: { kind: 'base64', mediaType, data },
          ...(cache ? { cache } : {}),
        };
      }
      return unsupported('content_part', 'Invalid chat input_audio part: requires data and format.');
    }
    return unsupported('content_part', `Unsupported chat content part: ${String((p as { type?: string }).type)}`);
  });
}

export function chatContentFromParts(
  parts: ContentPart[],
  protocol = 'openai-chat',
  options: ChatAdapterOptions = {},
): string | ChatMessageContentPart[] | null {
  const carrierExtensions = options.carrierExtensions !== false;
  if (parts.length === 0) return null;
  if (parts.every((p) => p.type === 'text' && (!p.cache || !carrierExtensions))) {
    return parts.map((p) => (p.type === 'text' ? p.text : '')).join('\n\n');
  }
  const cacheFields = (cache: CacheBreakpoint | undefined): Record<string, unknown> => ({
    ...(carrierExtensions && cache?.type ? { cache_control: cacheControlOf(cache) } : {}),
    ...(carrierExtensions && cache?.raw ? { prompt_cache_breakpoint: cache.raw } : {}),
  });
  const encoded: ChatMessageContentPart[] = [];
  for (const p of parts) {
    if (p.type === 'text') {
      encoded.push({
        type: 'text',
        text: p.text,
        ...cacheFields(p.cache),
      });
      continue;
    }
    if (p.type === 'image' && p.source.kind !== 'file') {
      const url = p.source.kind === 'base64'
        ? `data:${p.source.mediaType};base64,${p.source.data}`
        : p.source.url;
      // Chat Completions image_url.detail accepts low | high | auto; map Responses 'original' to 'high'.
      const detail = p.detail === 'original' ? 'high' : p.detail;
      encoded.push({
        type: 'image_url',
        image_url: { url, ...(detail ? { detail } : {}) },
        ...cacheFields(p.cache),
      });
      continue;
    }
    if (p.type === 'file' && p.source.kind === 'content') {
      // Expand Anthropic custom content documents deterministically so portable
      // Chat serves text + image without dropping context or throwing 400.
      const before = encoded.length;
      if (p.context) {
        encoded.push({ type: 'text', text: documentContextText(p.context, p.filename) });
      }
      const nested = chatContentFromParts(p.source.parts, protocol, options);
      if (typeof nested === 'string') {
        if (nested) encoded.push({ type: 'text', text: nested });
      } else if (Array.isArray(nested)) {
        encoded.push(...nested);
      }
      if (carrierExtensions && p.cache && encoded.length > before) {
        const last = encoded[encoded.length - 1]!;
        encoded[encoded.length - 1] = { ...last, ...cacheFields(p.cache) };
      }
      continue;
    }
    if (p.type === 'file' && (p.source.kind === 'base64' || p.source.kind === 'file')) {
      if (p.context) {
        encoded.push({ type: 'text', text: documentContextText(p.context, p.filename) });
      }
      const file = p.source.kind === 'base64'
        ? {
          file_data: `data:${p.source.mediaType};base64,${p.source.data}`,
          ...(p.filename ? { filename: p.filename } : {}),
        }
        : {
          file_id: p.source.fileId,
          ...(p.filename ? { filename: p.filename } : {}),
        };
      encoded.push({
        type: 'file',
        file,
        ...cacheFields(p.cache),
      });
      continue;
    }
    if (p.type === 'audio' && p.source.kind === 'base64') {
      encoded.push({
        type: 'input_audio',
        input_audio: {
          data: p.source.data,
          format: audioFormatFromMime(p.source.mediaType),
        },
        ...cacheFields(p.cache),
      });
      continue;
    }
    if (p.type === 'audio' && p.source.kind === 'id') {
      // Multi-turn assistant audio reference is placed on `message.audio`, not inside `content`.
      continue;
    }
    throw new IrUnsupportedError('content_part', `Chat cannot carry a ${p.type} part`, protocol);
  }
  return encoded.length > 0 ? encoded : null;
}

function generationFromChat(req: ChatCompletionRequest): GenerationParams | undefined {
  const out: GenerationParams = {};
  if (req.temperature !== undefined) out.temperature = req.temperature;
  if (req.top_p !== undefined) out.topP = req.top_p;
  if (req.max_tokens !== undefined) out.maxOutputTokens = req.max_tokens;
  else if (req.max_completion_tokens !== undefined) out.maxOutputTokens = req.max_completion_tokens;
  if (req.stop !== undefined) out.stop = Array.isArray(req.stop) ? req.stop : [req.stop];
  if (req.seed !== undefined) out.seed = req.seed;
  if (req.presence_penalty !== undefined) out.presencePenalty = req.presence_penalty;
  if (req.frequency_penalty !== undefined) out.frequencyPenalty = req.frequency_penalty;
  return Object.keys(out).length ? out : undefined;
}

function textFromChat(req: ChatCompletionRequest): TextConfig | undefined {
  const format = req.response_format;
  if (!format) return undefined;
  if (format.type === 'json_schema') {
    const detail = format.json_schema;
    if (!detail?.schema) {
      return unsupported('response_format', 'Chat json_schema response_format requires json_schema.schema.');
    }
    return {
      format: {
        type: 'json_schema',
        schema: canonicalJsonSchema(detail.schema) as Record<string, unknown>,
        ...(detail.name ? { name: detail.name } : {}),
        ...(detail.description ? { description: detail.description } : {}),
        ...(detail.strict !== undefined ? { strict: detail.strict } : {}),
      },
    };
  }
  if (format.type === 'json_object' || format.type === 'text') return { format: { type: format.type } };
  return unsupported('response_format', `Unsupported chat response_format: ${String((format as { type?: unknown }).type)}`);
}

/** Extract reasoning text across OpenAI-compatible dialects (`reasoning_content`, `reasoning`, `reasoning_details`). */
export function extractChatReasoningText(raw: unknown): string | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.reasoning_content === 'string') return obj.reasoning_content;
  if (typeof obj.reasoning === 'string') return obj.reasoning;
  if (Array.isArray(obj.reasoning_details)) {
    const parts = obj.reasoning_details
      .map((entry) => {
        if (!entry || typeof entry !== 'object') return '';
        const item = entry as Record<string, unknown>;
        if (typeof item.text === 'string') return item.text;
        if (typeof item.summary === 'string') return item.summary;
        return '';
      })
      .filter(Boolean);
    if (parts.length > 0) return parts.join('');
  }
  return undefined;
}

export function chatRequestToIR(req: ChatCompletionRequest): CanonicalRequest {
  const input: InputItem[] = [];
  for (const msg of req.messages) {
    if (msg.role === 'tool') {
      input.push({
        type: 'tool_result',
        callId: msg.tool_call_id ?? '',
        content: partsFromChat(msg.content),
        ...(msg.cache_control ? { cache: cacheOf(msg.cache_control) } : {}),
      });
      continue;
    }
    if (msg.role === 'assistant') {
      const reasoning = extractChatReasoningText(msg);
      if (reasoning) input.push({ type: 'reasoning', text: reasoning });
    }
    // Keep prose/refusal and tool calls in one contiguous assistant group. The
    // reverse adapter folds that group back into ONE chat assistant message.
    let assistantMessageEmitted = false;
    if (
      msg.role === 'assistant' &&
      (msg.content !== null && msg.content !== undefined) &&
      (typeof msg.content !== 'string' || msg.content.length > 0 || !msg.tool_calls?.length)
    ) {
      assistantMessageEmitted = true;
      input.push({
        type: 'message',
        role: 'assistant',
        content: partsFromChat(msg.content),
        ...(msg.name ? { name: msg.name } : {}),
        ...(msg.cache_control ? { cache: cacheOf(msg.cache_control) } : {}),
      });
    }
    if (msg.role === 'assistant' && msg.refusal) {
      input.push({ type: 'message', role: 'assistant', content: [{ type: 'refusal', text: msg.refusal }] });
    }
    if (msg.role === 'assistant' && msg.audio && typeof msg.audio.id === 'string' && msg.audio.id) {
      input.push({
        type: 'message',
        role: 'assistant',
        content: [{ type: 'audio', id: msg.audio.id, source: { kind: 'id', id: msg.audio.id } }],
      });
    }
    if (msg.role === 'assistant' && msg.tool_calls?.length) {
      const msgCache = !assistantMessageEmitted && msg.cache_control ? cacheOf(msg.cache_control) : undefined;
      msg.tool_calls.forEach((call, idx) => {
        const isLast = idx === msg.tool_calls!.length - 1;
        input.push({
          type: 'tool_call',
          id: call.id,
          callId: call.id,
          name: call.function.name,
          arguments: normalizeToolArgumentsToString(call.function.arguments),
          ...(isLast && msgCache ? { cache: msgCache } : {}),
        });
      });
      continue;
    }
    if (msg.role !== 'assistant') {
      input.push({
        type: 'message',
        role: msg.role,
        content: partsFromChat(msg.content),
        ...(msg.name ? { name: msg.name } : {}),
        ...(msg.cache_control ? { cache: cacheOf(msg.cache_control) } : {}),
      });
    } else if (!msg.reasoning_content && !msg.refusal && (msg.content === null || msg.content === undefined)) {
      // Preserve an explicitly empty assistant turn even without tool calls.
      input.push({ type: 'message', role: 'assistant', content: [] });
    }
  }

  const tools: ToolDef[] | undefined = req.tools?.map((t: ChatTool): ToolDef => ({
    type: 'function',
    function: {
      name: t.function.name,
      ...(t.function.description !== undefined ? { description: t.function.description } : {}),
      parameters: canonicalJsonSchema(t.function.parameters ?? { type: 'object', properties: {} }) as Record<string, unknown>,
      ...(typeof t.function.strict === 'boolean' ? { strict: t.function.strict } : {}),
      ...(t.function.cache_control ? { cache: cacheOf(t.function.cache_control) } : {}),
    },
  }));

  const generation = generationFromChat(req);
  const text = textFromChat(req);
  return {
    model: req.model,
    stream: req.stream === true,
    input,
    // Reserved mock-mode controls are gateway-only and never rendered upstream.
    ...Object.fromEntries(Object.entries(req).filter(([key]) => key.startsWith('__simulate_'))),
    ...(req.router_options ? {
      routerOptions: {
        ...(req.router_options.force_tier ? { forceTier: req.router_options.force_tier } : {}),
        ...(req.router_options.disable_fallback !== undefined ? { disableFallback: req.router_options.disable_fallback } : {}),
        ...(req.router_options.failover !== undefined ? { failover: req.router_options.failover } : {}),
        ...(req.router_options.session_id ? { sessionId: req.router_options.session_id } : {}),
        ...(req.router_options.client_ref ? { clientRef: req.router_options.client_ref } : {}),
        ...(req.router_options.parent_client_ref ? { parentClientRef: req.router_options.parent_client_ref } : {}),
        ...(req.router_options.agent_role === 'main' || req.router_options.agent_role === 'subagent'
          ? { agentRole: req.router_options.agent_role }
          : {}),
        ...(req.router_options.agent_id ?? req.router_options.subagent_id
          ? { agentId: req.router_options.agent_id ?? req.router_options.subagent_id }
          : {}),
        ...(req.router_options.parent_session_id ? { parentSessionId: req.router_options.parent_session_id } : {}),
        ...(req.router_options.parent_agent_id ? { parentAgentId: req.router_options.parent_agent_id } : {}),
        ...(req.router_options.purpose ? { purpose: req.router_options.purpose } : {}),
      },
    } : {}),
    ...(req.logit_bias !== undefined ? { logitBias: req.logit_bias } : {}),
    ...(req.logprobs !== undefined ? { logprobs: req.logprobs } : {}),
    ...(req.top_logprobs !== undefined ? { topLogprobs: req.top_logprobs } : {}),
    ...(tools?.length ? { tools } : {}),
    ...(req.tool_choice !== undefined
      ? {
        toolChoice:
          req.tool_choice === 'auto' || req.tool_choice === 'none' || req.tool_choice === 'required'
            ? { type: req.tool_choice }
            : { type: 'function' as const, name: req.tool_choice.function.name },
      }
      : {}),
    ...(req.parallel_tool_calls !== undefined ? { parallelToolCalls: req.parallel_tool_calls } : {}),
    ...(generation ? { generation } : {}),
    ...(text ? { text } : {}),
    ...(req.reasoning_effort || req.max_thinking_tokens !== undefined
      ? {
        reasoning: {
          ...(req.reasoning_effort ? { effort: req.reasoning_effort } : {}),
          ...(req.max_thinking_tokens !== undefined ? { budgetTokens: req.max_thinking_tokens } : {}),
        },
      }
      : {}),
    ...(req.prompt_cache_key || req.prompt_cache_retention || req.prompt_cache_options
      ? {
        cache: {
          ...(req.prompt_cache_key ? { key: req.prompt_cache_key } : {}),
          ...(req.prompt_cache_retention ? { retention: req.prompt_cache_retention } : {}),
          ...(req.prompt_cache_options ? { options: req.prompt_cache_options } : {}),
        },
      }
      : {}),
    ...(req.n !== undefined ? { n: req.n } : {}),
    ...(Array.isArray(req.modalities) && req.modalities.length > 0
      ? { outputModalities: req.modalities.filter((m): m is 'text' | 'audio' => m === 'text' || m === 'audio') }
      : {}),
    ...(req.audio && typeof req.audio === 'object'
      ? {
        audioOutput: {
          ...(typeof req.audio.voice === 'string' ? { voice: req.audio.voice } : {}),
          ...(typeof req.audio.format === 'string' ? { format: req.audio.format } : {}),
        },
      }
      : {}),
    ...(req.user !== undefined ? { user: req.user } : {}),
    ...(req.service_tier !== undefined ? { serviceTier: req.service_tier } : {}),
    ...(req.safety_identifier !== undefined ? { safetyIdentifier: req.safety_identifier } : {}),
    ...(req.stream_options !== undefined
      ? {
        streamOptions: {
          ...(req.stream_options.include_usage !== undefined ? { includeUsage: req.stream_options.include_usage } : {}),
        },
      }
      : {}),
    ...(req.metadata !== undefined ? { metadata: req.metadata } : {}),
  };
}

function appendAssistantContent(
  current: { content: string | ChatMessageContentPart[] | null },
  addition: ChatMessage['content'] | null,
): void {
  if (addition === null) return;
  if (typeof current.content === 'string' && typeof addition === 'string') {
    current.content += addition;
    return;
  }
  const left = typeof current.content === 'string'
    ? current.content ? [{ type: 'text' as const, text: current.content }] : []
    : current.content ?? [];
  const right = typeof addition === 'string'
    ? addition ? [{ type: 'text' as const, text: addition }] : []
    : addition;
  current.content = [...left, ...right];
}

/**
 * Translate a ladder level into the value an upstream's declared
 * `compatibility.reasoningField` expects. Three field families exist in the
 * wild:
 *  - a BOOLEAN switch (`enable_thinking`, `thinking.enabled`) → true unless the
 *    level is `none`;
 *  - the on/off STATE enum `thinking.type` (DeepSeek, Kimi) → `'enabled'`
 *    unless the level is `none`, then `'disabled'` — it is NOT an effort
 *    vocabulary and rejects a level token;
 *  - anything else (`reasoning.effort`, …) → the level token itself.
 * Nested paths (`thinking.type`, `reasoning.effort`) are written as nested
 * objects so those hosts work without a second knob.
 */
export function applyReasoningField(out: Record<string, unknown>, field: string, level: string): void {
  const isBooleanField = /^(enable_thinking|thinking\.enabled|reasoning\.enabled)$/.test(field);
  const isStateEnumField = /^thinking\.type$/.test(field);
  const value: unknown = isBooleanField
    ? level !== 'none'
    : isStateEnumField
      ? level === 'none' ? 'disabled' : 'enabled'
      : level;
  const segs = field.split('.');
  let node: Record<string, unknown> = out;
  for (let i = 0; i < segs.length - 1; i++) {
    const k = segs[i]!;
    if (!node[k] || typeof node[k] !== 'object' || Array.isArray(node[k])) node[k] = {};
    node = node[k] as Record<string, unknown>;
  }
  node[segs[segs.length - 1]!] = value;
}

/** IR → the legacy execution request / OpenAI-chat request. */
export function irToChatRequest(
  ir: CanonicalRequest,
  model: string,
  options: ChatAdapterOptions = {},
): ChatCompletionRequest {
  assertCanonicalRequestSupported(ir, 'openai-chat', {
    stripCarrierExtensions: options.carrierExtensions === false,
    model: options.model,
  });
  const messages: ChatMessage[] = [];
  let assistant: ChatMessage | undefined;
  const ensureAssistant = (): ChatMessage => {
    if (!assistant) {
      assistant = { role: 'assistant', content: '' };
      messages.push(assistant);
    }
    return assistant;
  };
  // Instructions BEFORE the conversation started fold into the wire's one prompt-level
  // system message, so cross-provider failover cannot duplicate the prompt. Instructions
  // the client sent AFTER the first user turn stay where they were sent — a chat message
  // list carries a role at any index, and this host-agnostic mapping is what keeps a
  // per-turn rule (a date line, a compaction hand-over note) scoped to its turn instead
  // of promoting it to a permanent head-of-prompt instruction.
  const systemPlan = planSystemPlacement(ir.input);
  const foldMidSystem = systemPlacementFor('openai-chat', options.compatibility) === 'fold';
  const systemChunks: string[] = [];
  let systemCache: CacheBreakpoint | undefined;
  if (ir.instructions) systemChunks.push(ir.instructions);

  for (const item of ir.input) {
    if (item.type === 'message' && (item.role === 'system' || item.role === 'developer')) {
      if (systemPlan.expired.includes(item)) continue;
      if (!foldMidSystem && systemPlan.midConversation.includes(item)) {
        assistant = undefined;
        messages.push({
          // `developer` is mapped to `system` here exactly as the leading fold does:
          // the long tail of chat-compat hosts 400 on the OpenAI `developer` role, and
          // `supportsDeveloperRole` stays inert (config/types.ts) for this adapter.
          role: 'system',
          content: systemItemText(item, () => unsupported('system_part', 'Chat system/developer messages carry text only.')),
          ...(options.carrierExtensions !== false && systemItemCache(item)
            ? { cache_control: cacheControlOf(systemItemCache(item)!) }
            : {}),
        });
        continue;
      }
      const texts = item.content.map((part) => {
        if (part.type !== 'text') unsupported('system_part', 'Chat system/developer messages carry text only.');
        if (!systemCache && part.cache) systemCache = part.cache;
        return part.text;
      });
      if (!texts.length) continue; // an empty block is not a block: emitting it adds separators only
      systemChunks.push(texts.join('\n\n'));
      if (!systemCache && item.cache) systemCache = item.cache;
      continue;
    }
    if (item.type === 'reasoning') {
      if (item.signature || item.encrypted) {
        unsupported('reasoning_signature', 'Chat cannot replay signed or encrypted reasoning items.');
      }
      const msg = ensureAssistant();
      msg.reasoning_content = [msg.reasoning_content, item.text, ...(item.summary ?? [])]
        .filter((v): v is string => typeof v === 'string' && v.length > 0)
        .join('\n');
      continue;
    }
    if (item.type === 'message' && item.role === 'assistant') {
      const msg = ensureAssistant();
      const refusals = item.content.filter((p): p is Extract<ContentPart, { type: 'refusal' }> => p.type === 'refusal');
      const audioRef = item.content.find(
        (p): p is Extract<ContentPart, { type: 'audio' }> => p.type === 'audio' && p.source.kind === 'id',
      );
      const visible = item.content.filter((p) => p.type !== 'refusal' && !(p.type === 'audio' && p.source.kind === 'id'));
      appendAssistantContent(msg, chatContentFromParts(visible, 'openai-chat', options));
      if (refusals.length) msg.refusal = [msg.refusal, ...refusals.map((r) => r.text)].filter(Boolean).join('\n');
      if (audioRef && audioRef.source.kind === 'id') msg.audio = { id: audioRef.source.id };
      if (item.name) msg.name = item.name;
      if (options.carrierExtensions !== false && item.cache) msg.cache_control = cacheControlOf(item.cache);
      continue;
    }
    if (item.type === 'tool_call') {
      if (item.signature) unsupported('tool_call_signature', 'Chat cannot replay a signed tool call.');
      const msg = ensureAssistant();
      msg.tool_calls = [
        ...(msg.tool_calls ?? []),
        {
          id: projectCarrierCallId(item.callId ?? item.id, 40),
          type: 'function',
          function: { name: item.name, arguments: item.arguments },
        },
      ];
      if (options.carrierExtensions !== false && item.cache) msg.cache_control = cacheControlOf(item.cache);
      continue;
    }
    assistant = undefined;
    if (item.type === 'tool_result') {
      // Non-text parts degrade in band ('[<kind> omitted]', tool-error.ts)
      // instead of refusing: the `role:"tool"` slot carries text only
      // (`toolResultContent: 'text-only'`), while the wire-level `parts` table
      // admitted the part, so refusing here was the gate/encoder divergence
      // ADR-0054 §4 names — the 2026-12-15 Anthropic-protocol (tool_result image)
      // 400s were exactly that refusal. The gate now admits non-text parts on a
      // text-only tool-result slot. The canonical IR is untouched; only this
      // rendered text carries the placeholder.
      const toolCache =
        item.cache ??
        item.content.find((p): p is Extract<ContentPart, { type: 'text' }> => p.type === 'text' && Boolean(p.cache))
          ?.cache ??
        item.content.find((p): p is ContentPart & { cache: NonNullable<typeof item.cache> } => 'cache' in p && Boolean(p.cache))
          ?.cache;
      messages.push({
        role: 'tool',
        // A failed tool result has no chat field; the caps tier ('inband')
        // re-encodes the status into the rendered text (tool-error.ts).
        content: (item.isError ? TOOL_RESULT_ERROR_MARKER : '') +
          item.content.map((p) => (p.type === 'text' ? p.text : toolResultOmittedMarker(p))).join('\n\n'),
        tool_call_id: projectCarrierCallId(item.callId, 40),
        ...(options.carrierExtensions !== false && toolCache ? { cache_control: cacheControlOf(toolCache) } : {}),
      });
      continue;
    }
    if (item.type === 'message') {
      messages.push({
        role: item.role,
        content: chatContentFromParts(item.content, 'openai-chat', options) ?? '',
        ...(item.name ? { name: item.name } : {}),
        ...(options.carrierExtensions !== false && item.cache ? { cache_control: cacheControlOf(item.cache) } : {}),
      });
      continue;
    }
    if (item.type === 'item_reference') {
      unsupported('item_reference', `Chat cannot resolve item_reference "${item.id}".`);
    }
    unsupported('input_item', `Chat cannot carry an extension item (${(item as { protocol?: string }).protocol ?? 'unknown'}).`);
  }

  if (systemChunks.length) {
    const vendorSystemCache = ir.vendor?.anthropic?.systemCache;
    if (!systemCache && vendorSystemCache && typeof vendorSystemCache === 'object') {
      systemCache = vendorSystemCache as CacheBreakpoint;
    }
    messages.unshift({
      role: 'system',
      content: systemChunks.join('\n\n'),
      ...(options.carrierExtensions !== false && systemCache ? { cache_control: cacheControlOf(systemCache) } : {}),
    });
  }

  const gen = ir.generation;
  const tools = ir.tools?.map((t) => {
    if (t.type !== 'function') {
      unsupported('tool_type', unsupportedToolKindMessage('openai-chat', t.type, false));
    }
    return {
      type: 'function' as const,
      function: {
        name: t.function.name,
        ...(t.function.description !== undefined ? { description: t.function.description } : {}),
        parameters: wireSchemaFor(t.function.parameters ?? { type: 'object', properties: {} }, 'openai-chat'),
        ...(t.function.strict !== undefined ? { strict: t.function.strict } : {}),
        ...(options.carrierExtensions !== false && t.function.cache
          ? { cache_control: cacheControlOf(t.function.cache) }
          : {}),
      },
    };
  });
  const toolChoice = ir.toolChoice
    ? ir.toolChoice.type === 'function'
      ? { type: 'function' as const, function: { name: ir.toolChoice.name } }
      : ir.toolChoice.type === 'auto' || ir.toolChoice.type === 'none' || ir.toolChoice.type === 'required'
        ? ir.toolChoice.type
        : ir.toolChoice.type === 'custom'
          ? unsupported('tool_choice', unsupportedToolKindMessage('openai-chat', 'custom', true))
          : unsupported('tool_choice', unsupportedToolKindMessage('openai-chat', String(ir.toolChoice.type), true))
    : undefined;
  if (ir.text?.verbosity) unsupported('text_verbosity', 'Chat cannot represent text.verbosity on this execution bridge.');
  if (ir.reasoning?.summary) unsupported('reasoning_summary', 'Chat cannot represent reasoning.summary.');
  for (const [code, value] of Object.entries({
    store: ir.store,
    previous_response_id: ir.previousResponseId,
    conversation: ir.conversation,
    prompt: ir.prompt,
    background: ir.background,
    include: ir.include,
    truncation: ir.truncation,
  })) {
    if (value !== undefined) unsupported(code, `Chat cannot represent ${code}.`);
  }

  return {
    model,
    stream: ir.stream,
    messages,
    ...(tools?.length ? { tools } : {}),
    ...(toolChoice !== undefined ? { tool_choice: toolChoice } : {}),
    ...(ir.parallelToolCalls !== undefined ? { parallel_tool_calls: ir.parallelToolCalls } : {}),
    ...(gen?.temperature !== undefined ? { temperature: gen.temperature } : {}),
    ...(gen?.topP !== undefined ? { top_p: gen.topP } : {}),
    ...(gen?.maxOutputTokens !== undefined ? { max_tokens: gen.maxOutputTokens } : {}),
    ...(gen?.stop ? { stop: gen.stop } : {}),
    ...(gen?.seed !== undefined ? { seed: gen.seed } : {}),
    ...(gen?.presencePenalty !== undefined ? { presence_penalty: gen.presencePenalty } : {}),
    ...(gen?.frequencyPenalty !== undefined ? { frequency_penalty: gen.frequencyPenalty } : {}),
    ...(ir.n !== undefined ? { n: ir.n } : {}),
    ...(ir.outputModalities?.length
      ? { modalities: ir.outputModalities.filter((m): m is 'text' | 'audio' => m === 'text' || m === 'audio') }
      : {}),
    ...(ir.audioOutput ? { audio: { ...ir.audioOutput } } : {}),
    ...(ir.logitBias !== undefined ? { logit_bias: ir.logitBias } : {}),
    ...(ir.logprobs !== undefined ? { logprobs: ir.logprobs } : {}),
    ...(ir.topLogprobs !== undefined ? { top_logprobs: ir.topLogprobs } : {}),
    ...(ir.text?.format
      ? {
        response_format:
          ir.text.format.type === 'json_schema'
            ? {
              type: 'json_schema' as const,
              json_schema: {
                name: ir.text.format.name ?? 'output',
                schema: wireSchemaFor(ir.text.format.schema, 'openai-chat'),
                ...(ir.text.format.description !== undefined ? { description: ir.text.format.description } : {}),
                ...(ir.text.format.strict !== undefined ? { strict: ir.text.format.strict } : {}),
              },
            }
            : { type: ir.text.format.type },
      }
      : {}),
    ...(ir.reasoning?.effort && !options.compatibility?.suppressReasoningEffort && !options.compatibility?.reasoningField
      ? { reasoning_effort: ir.reasoning.effort }
      : {}),
    ...(options.carrierExtensions !== false && ir.reasoning?.budgetTokens !== undefined
      ? { max_thinking_tokens: ir.reasoning.budgetTokens }
      : {}),
    ...(ir.cache?.key ? { prompt_cache_key: ir.cache.key } : {}),
    ...(options.carrierExtensions !== false && ir.cache?.retention ? { prompt_cache_retention: ir.cache.retention } : {}),
    ...(options.carrierExtensions !== false && ir.cache?.options ? { prompt_cache_options: ir.cache.options } : {}),
    ...(ir.user !== undefined ? { user: ir.user } : {}),
    ...(ir.serviceTier !== undefined ? { service_tier: ir.serviceTier } : {}),
    ...(ir.safetyIdentifier !== undefined ? { safety_identifier: ir.safetyIdentifier } : {}),
    ...(ir.streamOptions !== undefined
      ? {
        stream_options: {
          ...(ir.streamOptions.includeUsage !== undefined ? { include_usage: ir.streamOptions.includeUsage } : {}),
        },
      }
      : {}),
    ...(ir.metadata !== undefined ? { metadata: ir.metadata as Record<string, string> } : {}),
  };
}

export function usageToIR(usage: ChatCompletionResponse['usage']): Usage | undefined {
  if (!usage) return undefined;
  return {
    inputTokens: usage?.prompt_tokens ?? 0,
    outputTokens: usage?.completion_tokens ?? 0,
    ...(usage?.total_tokens !== undefined ? { totalTokens: usage.total_tokens } : {}),
    ...(usage?.prompt_tokens_details?.cached_tokens !== undefined
      ? { cachedInputTokens: usage.prompt_tokens_details.cached_tokens }
      : {}),
    ...(usage?.prompt_tokens_details?.audio_tokens !== undefined
      ? { audioInputTokens: usage.prompt_tokens_details.audio_tokens }
      : {}),
    ...(usage?.completion_tokens_details?.reasoning_tokens !== undefined
      ? { reasoningTokens: usage.completion_tokens_details.reasoning_tokens }
      : {}),
    ...(usage?.completion_tokens_details?.audio_tokens !== undefined
      ? { audioOutputTokens: usage.completion_tokens_details.audio_tokens }
      : {}),
    ...(usage?.completion_tokens_details?.accepted_prediction_tokens !== undefined
      ? { acceptedPredictionTokens: usage.completion_tokens_details.accepted_prediction_tokens }
      : {}),
    ...(usage?.completion_tokens_details?.rejected_prediction_tokens !== undefined
      ? { rejectedPredictionTokens: usage.completion_tokens_details.rejected_prediction_tokens }
      : {}),
    // Vendor-reported committed cost (plugin extension on the chat usage
    // frame). Passed through so bookings use the invoice, not a price table.
    ...(typeof usage?.cost_usd === 'number' && Number.isFinite(usage.cost_usd)
      ? { vendorCostUsd: usage.cost_usd }
      : {}),
    ...openCodeBalanceCost(usage),
  };
}

function choiceToCandidate(choice: ChatCompletionResponse['choices'][number]): CanonicalCandidate {
  const output: OutputItem[] = [];
  const reasoning = extractChatReasoningText(choice.message);
  if (reasoning) output.push({ type: 'reasoning', text: reasoning });
  if (choice.message.content !== null && choice.message.content !== undefined && choice.message.content !== '') {
    output.push({ type: 'message', role: 'assistant', content: partsFromChat(choice.message.content) });
  }
  if (choice.message.refusal) {
    output.push({ type: 'message', role: 'assistant', content: [{ type: 'refusal', text: choice.message.refusal }] });
  }
  if (choice.message.audio && typeof choice.message.audio === 'object') {
    const audio = choice.message.audio;
    const data = typeof audio.data === 'string' ? audio.data : '';
    const id = typeof audio.id === 'string' ? audio.id : undefined;
    const transcript = typeof audio.transcript === 'string' ? audio.transcript : undefined;
    const expiresAt = typeof audio.expires_at === 'number' ? audio.expires_at : undefined;
    if (data || id || transcript) {
      output.push({
        type: 'message',
        role: 'assistant',
        content: [{
          type: 'audio',
          ...(id ? { id } : {}),
          source: data
            ? { kind: 'base64', mediaType: 'audio/wav', data }
            : id
              ? { kind: 'id', id }
              : { kind: 'base64', mediaType: 'audio/wav', data: '' },
          ...(transcript !== undefined ? { transcript } : {}),
          ...(expiresAt !== undefined ? { expiresAt } : {}),
        }],
      });
    }
  }
  for (const call of choice.message.tool_calls ?? []) {
    // A lenient OpenAI-compatible server can return `tool_calls[]` with NO id. Mint it HERE, in canonical
    // state, so the session store, capture and every carrier see one name for one call.
    const id = upstreamToolCallId(call.id);
    output.push({
      type: 'tool_call',
      id,
      callId: id,
      name: call.function.name,
      arguments: normalizeToolArgumentsToString(call.function.arguments),
    });
  }
  const reason = choice.finish_reason;
  return {
    index: choice.index,
    status: reason === 'length' || reason === 'content_filter' ? 'incomplete' : 'completed',
    ...(reason ? { reason } : {}),
    output,
  };
}

export function chatResponseToIR(resp: ChatCompletionResponse): CanonicalResponse {
  const first = resp.choices[0];
  if (!first) unsupported('empty_response', 'Chat response has no choices.');
  const candidates = resp.choices.map(choiceToCandidate);
  const primary = candidates[0]!;
  return {
    id: resp.id,
    model: resp.model,
    createdAt: resp.created,
    status: primary.status,
    ...(primary.reason ? { reason: primary.reason } : {}),
    output: primary.output,
    ...(candidates.length > 1 ? { candidates } : {}),
    ...(resp.usage ? { usage: usageToIR(resp.usage) } : {}),
    ...(resp.system_fingerprint ? { systemFingerprint: resp.system_fingerprint } : {}),
  };
}

function candidateToChatChoice(
  candidate: CanonicalCandidate,
): ChatCompletionResponse['choices'][number] {
  const message: ChatCompletionResponse['choices'][number]['message'] = { role: 'assistant', content: '' };
  for (const item of candidate.output) {
    if (item.type === 'reasoning') {
      message.reasoning_content = [message.reasoning_content, item.text, ...(item.summary ?? [])]
        .filter((v): v is string => typeof v === 'string' && v.length > 0)
        .join('\n');
      continue;
    }
    if (item.type === 'tool_call') {
      message.tool_calls = [
        ...(message.tool_calls ?? []),
        {
          id: projectCarrierCallId(item.callId ?? item.id, 40),
          type: 'function',
          function: { name: item.name, arguments: item.arguments },
        },
      ];
      continue;
    }
    if (item.type === 'message') {
      const refusals = item.content.filter((p): p is Extract<ContentPart, { type: 'refusal' }> => p.type === 'refusal');
      const audios = item.content.filter((p): p is Extract<ContentPart, { type: 'audio' }> => p.type === 'audio');
      const visible = item.content.filter((p) => p.type !== 'refusal' && p.type !== 'audio');
      appendAssistantContent(message, chatContentFromParts(visible) ?? '');
      if (refusals.length) message.refusal = [message.refusal, ...refusals.map((r) => r.text)].filter(Boolean).join('\n');
      if (audios.length > 0) {
        const audio = audios[audios.length - 1]!;
        const wireAudio: NonNullable<ChatCompletionResponse['choices'][number]['message']['audio']> = {};
        if (audio.id) wireAudio.id = audio.id;
        else if (audio.source.kind === 'id') wireAudio.id = audio.source.id;
        if (audio.source.kind === 'base64' && audio.source.data) wireAudio.data = audio.source.data;
        if (audio.transcript !== undefined) wireAudio.transcript = audio.transcript;
        if (audio.expiresAt !== undefined) wireAudio.expires_at = audio.expiresAt;
        message.audio = wireAudio;
      }
      continue;
    }
    unsupported('output_item', `Chat cannot carry an extension output item (${item.type}).`);
  }
  const finish = candidate.status === 'incomplete'
    ? candidate.reason === 'content_filter' ? 'content_filter' : 'length'
    : candidate.status === 'failed'
      ? 'content_filter'
      : candidate.reason === 'tool_calls' || candidate.output.some((i) => i.type === 'tool_call')
        ? 'tool_calls'
        : 'stop';
  return { index: candidate.index, message, finish_reason: finish };
}

export function irToChatResponse(ir: CanonicalResponse, id: string, model: string): ChatCompletionResponse {
  assertCanonicalResponseSupported(ir, 'openai-chat');
  const candidates = ir.candidates?.length
    ? ir.candidates
    : [{ index: 0, status: ir.status, ...(ir.reason ? { reason: ir.reason } : {}), output: ir.output }];
  const usage = ir.usage;
  return {
    id,
    object: 'chat.completion',
    created: ir.createdAt ?? Math.floor(Date.now() / 1000),
    model,
    choices: candidates.map(candidateToChatChoice),
    ...(usage
      ? {
        usage: {
          prompt_tokens: usage.inputTokens,
          completion_tokens: usage.outputTokens,
          total_tokens: usage.totalTokens ?? usage.inputTokens + usage.outputTokens,
          ...(usage.cachedInputTokens !== undefined || usage.audioInputTokens !== undefined
            ? {
              prompt_tokens_details: {
                ...(usage.cachedInputTokens !== undefined ? { cached_tokens: usage.cachedInputTokens } : {}),
                ...(usage.audioInputTokens !== undefined ? { audio_tokens: usage.audioInputTokens } : {}),
              },
            }
            : {}),
          ...(usage.reasoningTokens !== undefined || usage.audioOutputTokens !== undefined ||
            usage.acceptedPredictionTokens !== undefined ||
            usage.rejectedPredictionTokens !== undefined
            ? {
              completion_tokens_details: {
                ...(usage.reasoningTokens !== undefined ? { reasoning_tokens: usage.reasoningTokens } : {}),
                ...(usage.audioOutputTokens !== undefined ? { audio_tokens: usage.audioOutputTokens } : {}),
                ...(usage.acceptedPredictionTokens !== undefined
                  ? { accepted_prediction_tokens: usage.acceptedPredictionTokens }
                  : {}),
                ...(usage.rejectedPredictionTokens !== undefined
                  ? { rejected_prediction_tokens: usage.rejectedPredictionTokens }
                  : {}),
              },
            }
            : {}),
        },
      }
      : {}),
    ...(ir.systemFingerprint ? { system_fingerprint: ir.systemFingerprint } : {}),
  };
}
