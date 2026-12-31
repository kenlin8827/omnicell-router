import { anthropicCacheOf as cacheOf } from '../cache-markers.js';
import crypto from 'node:crypto';
import type { ModelRegistration } from '../../config/types.js';
import { EFFORT_LADDER, type ReasoningEffort } from '../../types/router.js';
import { fitAnthropicMaxTokens } from '../generation-limit.js';
import { canonicalJsonSchema, wireSchemaFor } from '../schema-dialect.js';
import { IrUnsupportedError } from '../errors.js';
import type { ModelCapabilityHints } from '../capabilities.js';
import { baseMimeType, isTextLikeMime, parseBase64DataUrl } from '../media.js';
import { foreignSignatureMessage, hasForeignSignature } from '../signature-issuer.js';
import { openCodeBalanceCost } from './opencode-cost.js';
import { upstreamToolCallId, projectCarrierCallId } from '../tool-identity.js';
import {
  normalizeToolArgumentsToString,
  toolCallArgumentsForRequestObject,
  toolCallArgumentsForResponseObject,
} from './tool-arguments.js';
import { CLEAR_AT_NEXT_USER_MESSAGE, planSystemPlacement, systemItemCache, systemPlacementFor } from '../system-placement.js';
import type {
  CacheBreakpoint,
  CanonicalRequest,
  CanonicalResponse,
  ContentPart,
  GenerationParams,
  InputItem,
  OutputItem,
  Role,
  TextConfig,
  ToolDef,
  Usage,
} from '../types.js';
import {
  assertCanonicalRequestSupported,
  assertCanonicalResponseSupported,
  assertCanonicalStreamEventSupported,
} from '../validate.js';

const PROTOCOL = 'anthropic-messages' as const;

type Wire = Record<string, any>;

function record(value: unknown): Wire {
  return value && typeof value === 'object' ? value as Wire : {};
}

function fail(code: string, message: string): never {
  throw new IrUnsupportedError(code, message, PROTOCOL);
}

function cacheToWire(cache: CacheBreakpoint | undefined): Wire | undefined {
  if (!cache) return undefined;
  if (cache.raw) return cache.raw;
  if (cache.type) return { type: cache.type, ...(cache.ttl ? { ttl: cache.ttl } : {}) };
  return undefined;
}

function sourceFromWire(raw: unknown): ContentPart | undefined {
  const source = record(raw);
  if (source.type === 'base64' && typeof source.data === 'string' && typeof source.media_type === 'string') {
    return {
      type: 'image',
      source: { kind: 'base64', mediaType: source.media_type, data: source.data },
    };
  }
  if (source.type === 'url' && typeof source.url === 'string') {
    const inline = parseBase64DataUrl(source.url);
    return {
      type: 'image',
      source: inline
        ? { kind: 'base64', mediaType: inline.mediaType, data: inline.data }
        : { kind: 'url', url: source.url },
    };
  }
  if (source.type === 'file' && typeof source.file_id === 'string') {
    return { type: 'image', source: { kind: 'file', fileId: source.file_id, issuer: 'anthropic' } };
  }
  return undefined;
}

function partFromWire(raw: unknown): ContentPart {
  const block = record(raw);
  const cache = cacheOf(block.cache_control);
  if (block.type === 'text' && typeof block.text === 'string') {
    return {
      type: 'text', text: block.text,
      ...(Array.isArray(block.citations) ? {
        annotations: block.citations.map((payload) => ({ type: 'extension' as const, protocol: PROTOCOL, payload })),
      } : {}),
      ...(cache ? { cache } : {}),
    };
  }
  if (block.type === 'image') {
    const part = sourceFromWire(block.source);
    if (part) return { ...part, ...(cache ? { cache } : {}) };
  }
  if (block.type === 'document') {
    const source = record(block.source);
    const common = {
      ...(typeof block.title === 'string' ? { filename: block.title } : {}),
      ...(typeof block.context === 'string' ? { context: block.context } : {}),
      ...(cache ? { cache } : {}),
      ...(block.citations !== undefined ? { vendor: { [PROTOCOL]: { citations: block.citations } } } : {}),
    };
    if (source.type === 'base64' && typeof source.data === 'string') {
      return {
        type: 'file',
        source: {
          kind: 'base64',
          mediaType: typeof source.media_type === 'string' ? source.media_type : 'application/pdf',
          data: source.data,
        },
        ...common,
      };
    }
    if (source.type === 'url' && typeof source.url === 'string') {
      const inline = parseBase64DataUrl(source.url);
      return {
        type: 'file',
        source: inline
          ? { kind: 'base64', mediaType: inline.mediaType, data: inline.data }
          : { kind: 'url', url: source.url },
        ...common,
      };
    }
    if (source.type === 'file' && typeof source.file_id === 'string') {
      return { type: 'file', source: { kind: 'file', fileId: source.file_id, issuer: 'anthropic' }, ...common };
    }
    if (source.type === 'text' && typeof source.data === 'string') {
      return {
        type: 'file',
        source: {
          kind: 'base64',
          mediaType: typeof source.media_type === 'string' ? source.media_type : 'text/plain',
          data: Buffer.from(source.data, 'utf8').toString('base64'),
        },
        ...common,
      };
    }
    if (source.type === 'content' && Array.isArray(source.content)) {
      return {
        type: 'file',
        source: {
          kind: 'content',
          parts: source.content.map(partFromWire),
        },
        ...common,
      };
    }
  }
  // Unknown blocks stay opaque. Same-carrier passthrough can replay them;
  // cross-carrier conversion fails at the common capability gate.
  return { type: 'extension', protocol: PROTOCOL, payload: raw };
}

function partToWire(part: ContentPart): Wire {
  if (part.type === 'extension') {
    if (part.protocol !== PROTOCOL) fail('content_part', `Cannot convert ${part.protocol} content.`);
    return record(part.payload);
  }
  const cache = 'cache' in part ? cacheToWire(part.cache) : undefined;
  if (part.type === 'text') {
    const citations = part.annotations?.map((annotation) => {
      if (annotation.type !== 'extension' || annotation.protocol !== PROTOCOL) {
        fail('annotation', `Anthropic cannot convert ${annotation.type} annotations without a carrier-native mapping.`);
      }
      return annotation.payload;
    });
    return {
      type: 'text', text: part.text,
      ...(citations ? { citations } : {}),
      ...(cache ? { cache_control: cache } : {}),
    };
  }
  if (part.type === 'image') {
    const source = part.source.kind === 'base64'
      ? { type: 'base64', media_type: baseMimeType(part.source.mediaType), data: part.source.data }
      : part.source.kind === 'url'
        ? { type: 'url', url: part.source.url }
        : { type: 'file', file_id: part.source.fileId };
    return { type: 'image', source, ...(cache ? { cache_control: cache } : {}) };
  }
  if (part.type === 'file') {
    const source = part.source.kind === 'base64'
      ? (() => {
        const mime = baseMimeType(part.source.mediaType);
        // Anthropic document blocks only accept `application/pdf` under source.type "base64";
        // UTF-8 text-like documents (plain text, markdown, csv, json, etc.) must be rendered
        // as source.type "text" so cross-protocol text files never trigger upstream 400.
        if (isTextLikeMime(mime)) {
          return {
            type: 'text',
            media_type: 'text/plain',
            data: Buffer.from(part.source.data, 'base64').toString('utf8'),
          };
        }
        return { type: 'base64', media_type: mime, data: part.source.data };
      })()
      : part.source.kind === 'url'
        ? { type: 'url', url: part.source.url }
        : part.source.kind === 'content'
          ? { type: 'content', content: part.source.parts.map(partToWire) }
          : { type: 'file', file_id: part.source.fileId };
    const citations = part.vendor?.[PROTOCOL]?.citations;
    return {
      type: 'document', source,
      ...(part.filename ? { title: part.filename } : {}),
      ...(part.context !== undefined ? { context: part.context } : {}),
      ...(citations !== undefined ? { citations } : {}),
      ...(cache ? { cache_control: cache } : {}),
    };
  }
  fail('content_part', `Anthropic cannot carry ${part.type} content.`);
}

function itemsFromMessage(
  role: Extract<Role, 'user' | 'assistant' | 'system' | 'developer'>,
  rawContent: unknown,
  clearAt?: 'next_user_message',
): InputItem[] {
  const scope = clearAt ? { clearAt } : {};
  if (typeof rawContent === 'string') {
    return [{ type: 'message', role, content: rawContent ? [{ type: 'text', text: rawContent }] : [], ...scope }];
  }
  const blocks = Array.isArray(rawContent) ? rawContent : [];
  const items: InputItem[] = [];
  let messageParts: ContentPart[] = [];
  const flush = (): void => {
    if (!messageParts.length) return;
    items.push({ type: 'message', role, content: messageParts, ...scope });
    messageParts = [];
  };
  for (const raw of blocks) {
    const block = record(raw);
    if (block.type === 'tool_use') {
      flush();
      const callId = upstreamToolCallId(block.id);
      items.push({
        type: 'tool_call',
        id: callId,
        callId,
        name: String(block.name ?? ''),
        arguments: normalizeToolArgumentsToString(block.input),
        ...(cacheOf(block.cache_control) ? { cache: cacheOf(block.cache_control) } : {}),
      });
      continue;
    }
    if (block.type === 'tool_result') {
      flush();
      const content = typeof block.content === 'string'
        ? [{ type: 'text' as const, text: block.content }]
        : (Array.isArray(block.content) ? block.content : []).map(partFromWire);
      items.push({
        type: 'tool_result',
        callId: String(block.tool_use_id ?? ''),
        content,
        ...(block.is_error === true ? { isError: true } : {}),
        ...(cacheOf(block.cache_control) ? { cache: cacheOf(block.cache_control) } : {}),
      });
      continue;
    }
    if (block.type === 'thinking' || block.type === 'redacted_thinking') {
      flush();
      items.push({
        type: 'reasoning',
        ...(typeof block.thinking === 'string' ? { text: block.thinking } : {}),
        ...(typeof block.signature === 'string' ? { signature: block.signature } : {}),
        ...(typeof block.data === 'string' ? { encrypted: block.data } : {}),
        ...(typeof block.signature === 'string' || typeof block.data === 'string' ? { issuer: 'anthropic' as const } : {}),
        vendor: { anthropic: { blockType: block.type } },
      });
      continue;
    }
    messageParts.push(partFromWire(block));
  }
  flush();
  if (!items.length) items.push({ type: 'message', role, content: [], ...scope });
  return items;
}

function systemToIR(system: unknown): {
  instructions?: string;
  systemCache?: CacheBreakpoint;
  systemBlocks?: Wire[];
} {
  if (typeof system === 'string') return system ? { instructions: system } : {};
  if (!Array.isArray(system)) return system === undefined || system === null ? {} : fail('system', 'Anthropic system must be a string or block array.');
  const texts: string[] = [];
  let systemCache: CacheBreakpoint | undefined;
  for (const raw of system) {
    const block = record(raw);
    if (block.type !== 'text' || typeof block.text !== 'string') {
      fail('system_block', `Unsupported Anthropic system block: ${String(block.type)}.`);
    }
    texts.push(block.text);
    systemCache ??= cacheOf(block.cache_control);
  }
  return {
    ...(texts.length ? { instructions: texts.join('\n\n') } : {}),
    ...(systemCache ? { systemCache } : {}),
    ...(system.length ? { systemBlocks: system.map((block) => ({ ...record(block) })) } : {}),
  };
}

/**
 * The vendor scopes a turn-bound instruction with `clear_at`. Claude Code writes it
 * on the MESSAGE (`{role:"system",content:[…],clear_at:"next_user_message"}`, seen in
 * its bundle), while its own 400 grammar reports the field under
 * `messages.N.content.M` as well (`/^messages\.\d+(?:\.content\.\d+)?\.clear_at:/`),
 * so a block-level declaration scopes the message too. Any other value — `"next_turn"`,
 * a number — is treated as ABSENT rather than guessed: an unknown scope is not a known
 * one, and the safe reading of an unrecognised value is the vendor default (the
 * instruction stands until the conversation ends).
 */
function readClearAt(message: Record<string, unknown>): 'next_user_message' | undefined {
  if (message.clear_at === CLEAR_AT_NEXT_USER_MESSAGE) return CLEAR_AT_NEXT_USER_MESSAGE;
  const blocks = Array.isArray(message.content) ? message.content : [];
  return blocks.some((raw) => record(raw).clear_at === CLEAR_AT_NEXT_USER_MESSAGE) ? CLEAR_AT_NEXT_USER_MESSAGE : undefined;
}

/** Anthropic Messages request → Canonical IR. No Chat-shaped intermediate. */
export function anthropicRequestToIR(body: unknown): CanonicalRequest {
  const req = record(body);
  if (!Array.isArray(req.messages) || req.messages.length === 0) {
    fail('messages', 'Invalid request: "messages" array is required.');
  }
  const input: InputItem[] = [];
  for (const raw of req.messages) {
    const message = record(raw);
    if (message.role !== 'user' && message.role !== 'assistant' && message.role !== 'system' && message.role !== 'developer') {
      fail('role', `Invalid Anthropic role: ${String(message.role)}.`);
    }
    input.push(...itemsFromMessage(message.role, message.content, readClearAt(message)));
  }
  const system = systemToIR(req.system);
  const tools = Array.isArray(req.tools) ? req.tools.map((raw): ToolDef => {
    const tool = record(raw);
    if (typeof tool.name !== 'string') fail('tool', 'Anthropic function tools require a name.');
    return {
      type: 'function',
      function: {
        name: tool.name,
        ...(typeof tool.description === 'string' ? { description: tool.description } : {}),
        parameters: canonicalJsonSchema(record(tool.input_schema)) as Record<string, unknown>,
        ...(typeof tool.strict === 'boolean' ? { strict: tool.strict } : {}),
        ...(cacheOf(tool.cache_control) ? { cache: cacheOf(tool.cache_control) } : {}),
      },
    };
  }) : undefined;
  if (req.tools !== undefined && !Array.isArray(req.tools)) fail('tools', 'Anthropic tools must be an array.');
  const choice = record(req.tool_choice);
  const toolChoice = choice.type === 'auto' || choice.type === 'none'
    ? { type: choice.type }
    : choice.type === 'any'
      ? { type: 'required' as const }
      : choice.type === 'tool' && typeof choice.name === 'string'
        ? { type: 'function' as const, name: choice.name }
        : undefined;
  if (req.tool_choice !== undefined && !toolChoice) fail('tool_choice', 'Unsupported Anthropic tool_choice.');
  const thinking = record(req.thinking);
  const outputConfig = record(req.output_config);
  let text: TextConfig | undefined;
  if (outputConfig.format !== undefined) {
    if (!outputConfig.format || typeof outputConfig.format !== 'object' || Array.isArray(outputConfig.format)) {
      fail('response_format', 'Anthropic output_config.format must be an object.');
    }
    const fmt = record(outputConfig.format);
    if (fmt.type === 'json_schema') {
      if (!fmt.schema || typeof fmt.schema !== 'object' || Array.isArray(fmt.schema)) {
        fail('response_format', 'Anthropic output_config.format json_schema requires a schema object.');
      }
      text = {
        format: {
          type: 'json_schema',
          schema: canonicalJsonSchema(record(fmt.schema)) as Record<string, unknown>,
          ...(typeof fmt.name === 'string' ? { name: fmt.name } : {}),
          ...(typeof fmt.description === 'string' ? { description: fmt.description } : {}),
          ...(typeof fmt.strict === 'boolean' ? { strict: fmt.strict } : {}),
        },
      };
    } else if (fmt.type === 'json_object' || fmt.type === 'text') {
      text = { format: { type: fmt.type } };
    } else {
      fail('response_format', `Unsupported Anthropic output_config.format.type: ${String(fmt.type)}.`);
    }
  }
  const configuredEffort = typeof outputConfig.effort === 'string' && (EFFORT_LADDER as readonly string[]).includes(outputConfig.effort)
    ? outputConfig.effort as ReasoningEffort
    : undefined;
  if (outputConfig.effort !== undefined && !configuredEffort) {
    fail('reasoning_effort', `Unsupported Anthropic output_config.effort: ${String(outputConfig.effort)}.`);
  }
  // thinking.type='enabled' demands a positive integer budget_tokens. A missing,
  // non-number or <=0 budget with no effort fallback would silently disable thinking
  // the client explicitly asked for (prompt integrity / reasoning-chain gate) — refuse.
  if (thinking.type === 'enabled' && !configuredEffort
    && (typeof thinking.budget_tokens !== 'number' || !Number.isFinite(thinking.budget_tokens) || thinking.budget_tokens <= 0)) {
    fail('thinking_budget', 'Anthropic thinking.type "enabled" requires a positive budget_tokens.');
  }
  const metadata = record(req.metadata);
  const generation: GenerationParams = {
    ...(typeof req.max_tokens === 'number' && Number.isFinite(req.max_tokens) && req.max_tokens > 0
      ? { maxOutputTokens: req.max_tokens }
      : {}),
    ...(typeof req.temperature === 'number' ? { temperature: req.temperature } : {}),
    ...(typeof req.top_p === 'number' ? { topP: req.top_p } : {}),
    ...(typeof req.top_k === 'number' ? { topK: req.top_k } : {}),
    ...(Array.isArray(req.stop_sequences) ? { stop: req.stop_sequences } : {}),
  };
  return {
    model: typeof req.model === 'string' && req.model.trim() ? req.model.trim() : 'auto',
    stream: req.stream === true,
    ...(system.instructions ? { instructions: system.instructions } : {}),
    input,
    ...(tools?.length ? { tools } : {}),
    ...(toolChoice ? { toolChoice } : {}),
    ...(toolChoice && choice.disable_parallel_tool_use === true ? { parallelToolCalls: false } : {}),
    ...(Object.keys(generation).length ? { generation } : {}),
    ...(text ? { text } : {}),
    ...(thinking.type === 'enabled' || configuredEffort || thinking.type === 'disabled'
      ? {
        reasoning: {
          ...(thinking.type === 'enabled' && typeof thinking.budget_tokens === 'number'
            ? { budgetTokens: thinking.budget_tokens }
            : {}),
          ...(configuredEffort ? { effort: configuredEffort } : thinking.type === 'disabled' ? { effort: 'none' as const } : {}),
        },
      }
      : {}),
    ...(typeof metadata.user_id === 'string' ? { user: metadata.user_id } : {}),
    ...(outputConfig.format || system.systemCache || system.systemBlocks
      ? {
        vendor: {
          anthropic: {
            ...(outputConfig.format ? { outputFormat: outputConfig.format } : {}),
            ...(system.systemCache ? { systemCache: system.systemCache } : {}),
            ...(system.systemBlocks ? { systemBlocks: system.systemBlocks } : {}),
          },
        },
      }
      : {}),
  };
}

function appendMessage(messages: Wire[], role: 'user' | 'assistant', blocks: Wire[]): void {
  if (!blocks.length) return;
  const previous = messages[messages.length - 1];
  if (previous?.role === role && Array.isArray(previous.content)) previous.content.push(...blocks);
  else messages.push({ role, content: blocks });
}

function reasoningToWire(item: Extract<InputItem, { type: 'reasoning' }>): Wire {
  // A signature minted by another vendor is not ours to read back: Anthropic
  // would reject the bytes, or — for an opaque blob replayed as
  // `redacted_thinking` — accept the shape and misread its contents.
  if (hasForeignSignature(item, PROTOCOL)) fail('reasoning_signature', foreignSignatureMessage(item, PROTOCOL));
  const redacted = item.vendor?.anthropic?.blockType === 'redacted_thinking' || (!item.text && item.encrypted);
  if (redacted) {
    if (!item.encrypted) fail('reasoning_signature', 'Redacted Anthropic thinking requires its opaque data.');
    return { type: 'redacted_thinking', data: item.encrypted };
  }
  return {
    type: 'thinking',
    thinking: item.text ?? '',
    ...(item.signature ? { signature: item.signature } : {}),
  };
}

/** Canonical IR → Anthropic Messages request. */
export function canonicalToAnthropicPayload(
  ir: CanonicalRequest,
  model: ModelRegistration,
  compatibility?: ModelRegistration['compatibility'],
): Wire {
  assertCanonicalRequestSupported(ir, PROTOCOL, { model: model as ModelCapabilityHints });
  const messages: Wire[] = [];
  // Only items BEFORE the first user turn belong in the top-level `system` field. An
  // instruction the client sent later is a per-turn instruction and the Messages wire
  // carries it at that position; relocating it into `system` would promote a scoped rule
  // to a permanent one, and `clear_at` says the rule is meant to expire.
  // `foldMidConversationSystem` is the operator's declared opt-out for a host behind
  // this wire that rejects a mid-conversation `system` turn.
  const foldMidSystem = systemPlacementFor('anthropic-messages', compatibility) === 'fold';
  const systemPlan = planSystemPlacement(ir.input);
  const systemMessages = foldMidSystem ? [...systemPlan.leading, ...systemPlan.midConversation] : systemPlan.leading;
  for (const item of ir.input) {
    if (item.type === 'message') {
      if (item.role === 'system' || item.role === 'developer') {
        if (systemPlan.expired.includes(item) || foldMidSystem || !systemPlan.midConversation.includes(item)) continue;
        const blocks = item.content.map((part) => {
          if (part.type !== 'text') fail('system_part', 'Anthropic system prompts carry text only.');
          return partToWire(part);
        });
        if (!blocks.length) continue;
        const wireCache = cacheToWire(item.cache);
        if (wireCache) {
          const last = blocks[blocks.length - 1]!;
          if (last.cache_control) fail('cache_item_breakpoint', 'Message and final-part cache breakpoints cannot be merged.');
          last.cache_control = wireCache;
        }
        // Never merged into a neighbouring turn: a system item is its own message.
        messages.push({
          role: 'system',
          content: blocks,
          ...(item.clearAt ? { clear_at: item.clearAt } : {}),
        });
        continue;
      }
      const blocks = item.content.map((part) => partToWire(part));
      if (item.cache) {
        const last = blocks.at(-1);
        if (!last) fail('cache_item_breakpoint', 'An Anthropic message cache breakpoint requires a content block.');
        if (last.cache_control) fail('cache_item_breakpoint', 'Message and final-part cache breakpoints cannot be merged.');
        last.cache_control = cacheToWire(item.cache);
      }
      appendMessage(messages, item.role, blocks);
      continue;
    }
    if (item.type === 'reasoning') {
      appendMessage(messages, 'assistant', [reasoningToWire(item)]);
      continue;
    }
    if (item.type === 'tool_call') {
      appendMessage(messages, 'assistant', [{
        type: 'tool_use',
        id: projectCarrierCallId(item.callId ?? item.id, 64),
        name: item.name,
        input: toolCallArgumentsForRequestObject(item),
        ...(cacheToWire(item.cache) ? { cache_control: cacheToWire(item.cache) } : {}),
      }]);
      continue;
    }
    if (item.type === 'tool_result') {
      const content = item.content.map((part) => partToWire(part));
      appendMessage(messages, 'user', [{
        type: 'tool_result', tool_use_id: projectCarrierCallId(item.callId, 64),
        content: content.every((part) => part.type === 'text' && part.cache_control === undefined && part.citations === undefined)
          ? content.map((part) => part.text).join('\n')
          : content,
        ...(item.isError ? { is_error: true } : {}),
        ...(cacheToWire(item.cache) ? { cache_control: cacheToWire(item.cache) } : {}),
      }]);
      continue;
    }
    if (item.type === 'extension' && item.protocol === PROTOCOL) {
      const raw = record(item.payload);
      appendMessage(messages, raw.role === 'assistant' ? 'assistant' : 'user', [raw]);
      continue;
    }
    fail('input_item', 'Anthropic cannot resolve item references or foreign extension items.');
  }
  const systemText = [ir.instructions, ...systemMessages.map((item) => item.content
    .map((part) => part.type === 'text' ? part.text : fail('system_part', 'Anthropic system prompts carry text only.'))
    .join('\n\n'))].filter(Boolean).join('\n\n');
  const declaredCache = (() => {
    for (const item of systemMessages) {
      if (item.cache) return item.cache;
      for (const part of item.content) {
        if (part.type === 'text' && part.cache) return part.cache;
      }
    }
    return undefined;
  })();
  const vendorCache = ir.vendor?.anthropic?.systemCache;
  const vendorBlocks = ir.vendor?.anthropic?.systemBlocks;
  const originalBlocks = systemMessages.length === 0 && Array.isArray(vendorBlocks) &&
    vendorBlocks.every((block) => record(block).type === 'text' && typeof record(block).text === 'string')
    ? vendorBlocks as Wire[]
    : undefined;
  const originalText = originalBlocks?.map((block) => String(block.text)).join('\n\n');
  const replayOriginal = originalBlocks !== undefined && originalText === systemText && declaredCache === undefined;
  const systemCache = declaredCache ?? (vendorCache && typeof vendorCache === 'object'
    ? vendorCache as CacheBreakpoint
    : undefined);
  const systemWire = cacheToWire(systemCache);
  // `clear_at` on a PROMPT-LEVEL instruction is rare but expressible: the top-level
  // `system` array carries the scope per entry. Folding it away would be a silent drop.
  const expiringLeading = systemMessages.some((item) => item.clearAt !== undefined);
  const leadingEntries = (): Wire[] => [
    ...(ir.instructions ? [{ type: 'text', text: ir.instructions }] : []),
    ...systemMessages.map((item) => {
      const text = item.content
        .map((part) => part.type === 'text' ? part.text : fail('system_part', 'Anthropic system prompts carry text only.'))
        .join('\n\n');
      const cache = cacheToWire(systemItemCache(item));
      return {
        type: 'text',
        text,
        ...(cache ? { cache_control: cache } : {}),
        ...(item.clearAt ? { clear_at: item.clearAt } : {}),
      };
    }),
  ];
  const system = replayOriginal
    ? originalBlocks.map((block) => ({ ...block }))
    : expiringLeading
      // A leading instruction that declares `clear_at` cannot be joined into one block:
      // the scope belongs to that entry, and a joined block would make a turn-scoped rule
      // permanent. Emit one top-level entry per source so each keeps its own scope.
      ? leadingEntries()
      : systemText
      // Never invent a cache breakpoint the client did not declare.
      ? [{ type: 'text', text: systemText, ...(systemWire ? { cache_control: systemWire } : {}) }]
      : undefined;
  // One pure fit drives both the Anthropic wire and the trace report
  // (`fitAnthropicMaxTokens`): a missing client ask resolves to the candidate's
  // `limit.output` (falling back to 4096 only when it declares none), thinking
  // headroom (`budget + 1024`) must never raise the ask back above that cap,
  // and the budget shrinks with the cap or drops when the cap cannot fit the
  // 1024 floor.
  const fit = fitAnthropicMaxTokens(ir, model.maxOutputTokens);
  const maxTokens = fit.maxOutputTokens;
  const thinking: Wire | undefined = fit.thinkingBudget !== undefined
    ? { type: 'enabled', budget_tokens: fit.thinkingBudget }
    : undefined;
  const tools = ir.tools?.map((tool) => {
    if (tool.type !== 'function') fail('tool_type', `Anthropic carries function tools only, not ${tool.type}.`);
    return {
      name: tool.function.name,
      ...(tool.function.description !== undefined ? { description: tool.function.description } : {}),
      input_schema: wireSchemaFor(tool.function.parameters ?? { type: 'object', properties: {} }, PROTOCOL),
      ...(tool.function.strict !== undefined ? { strict: tool.function.strict } : {}),
      ...(cacheToWire(tool.function.cache) ? { cache_control: cacheToWire(tool.function.cache) } : {}),
    };
  });
  const disableParallel = ir.parallelToolCalls === false && !!tools?.length;
  const toolChoice = ir.toolChoice
    ? ir.toolChoice.type === 'required'
      ? { type: 'any' }
      : ir.toolChoice.type === 'function'
        ? { type: 'tool', name: ir.toolChoice.name }
        : ir.toolChoice.type === 'auto' || ir.toolChoice.type === 'none'
          ? { type: ir.toolChoice.type }
          : fail('tool_choice', `Anthropic cannot express ${ir.toolChoice.type}.`)
    : undefined;
  const applyDisableParallel = disableParallel && toolChoice?.type !== 'none';
  const format = ir.text?.format?.type === 'json_schema' ? ir.text.format : undefined;
  const schemaFormat = format
    ? {
      type: 'json_schema',
      schema: wireSchemaFor(format.schema, PROTOCOL),
      ...(format.name !== undefined ? { name: format.name } : {}),
      ...(format.description !== undefined ? { description: format.description } : {}),
      ...(format.strict !== undefined ? { strict: format.strict } : {}),
    }
    : undefined;
  const outputFormat = ir.vendor?.anthropic?.outputFormat;
  return {
    model: model.upstreamModel,
    max_tokens: maxTokens,
    messages,
    ...(system ? { system } : {}),
    ...(ir.generation?.temperature !== undefined && model.temperature !== false && !thinking
      ? { temperature: ir.generation.temperature }
      : {}),
    ...(ir.generation?.topP !== undefined && !thinking ? { top_p: ir.generation.topP } : {}),
    ...(ir.generation?.topK !== undefined && !thinking ? { top_k: ir.generation.topK } : {}),
    ...(ir.generation?.stop?.length ? { stop_sequences: ir.generation.stop } : {}),
    ...(thinking ? { thinking } : {}),
    ...(tools?.length ? { tools } : {}),
    ...(toolChoice || applyDisableParallel
      ? { tool_choice: { ...(toolChoice ?? { type: 'auto' }), ...(applyDisableParallel ? { disable_parallel_tool_use: true } : {}) } }
      : {}),
    ...(schemaFormat || outputFormat
      ? { output_config: { format: schemaFormat ?? outputFormat } }
      : {}),
    ...(ir.user ? { metadata: { user_id: ir.user } } : {}),
  };
}

/**
 * Dial-boundary guard for Anthropic Messages requests:
 * 1. Every historical `thinking` block in `messages` must carry a non-empty
 *    official signature (Anthropic hard-400s on missing or empty signatures).
 *    Fold unsigned `thinking` text into an ordinary `text` block (preserving
 *    any `cache_control`), drop empty unsigned blocks (forwarding any
 *    `cache_control` to the adjacent surviving block so breakpoints are never
 *    dropped), and merge adjacent same-role non-system messages if an
 *    assistant turn became empty.
 * 2. When `thinking` is enabled (`enabled` / `adaptive`, anything other than
 *    `disabled`), Anthropic also hard-400s if the trailing active tool-use
 *    assistant turn (followed by `tool_result` user messages, including those
 *    carrying inline `<system-reminder>` text alongside `tool_result`) does
 *    not start with a signed `thinking` or `redacted_thinking` block — a
 *    guaranteed failure after switching from another vendor/deployment
 *    mid-tool-loop. Omit `thinking` for that continuation turn only so the
 *    tool loop completes; the next user turn enables thinking normally.
 *
 * Applied ONLY at the provider executor (the real dial), never in the shared
 * request encoder, which native-chain loopback projection relies on to stay
 * permissive.
 */
export function foldUnsignedThinkingBlocks(payload: Wire): Wire {
  const toBlocks = (content: unknown): Wire[] | null => {
    if (Array.isArray(content)) return content as Wire[];
    if (typeof content === 'string') return [{ type: 'text', text: content }];
    return null;
  };
  const messages = Array.isArray(payload.messages) ? payload.messages : [];
  let changed = false;
  const rewritten: Wire[] = [];
  for (const message of messages) {
    if (!Array.isArray(message?.content)) {
      const prev = rewritten[rewritten.length - 1];
      if (
        changed &&
        prev &&
        prev.role === message?.role &&
        (message.role === 'user' || message.role === 'assistant')
      ) {
        const prevBlocks = toBlocks(prev.content);
        const nextBlocks = toBlocks(message.content);
        if (prevBlocks && nextBlocks) {
          rewritten[rewritten.length - 1] = { ...prev, content: [...prevBlocks, ...nextBlocks] };
          continue;
        }
      }
      rewritten.push(message);
      continue;
    }
    const blocks: Wire[] = [];
    let messageChanged = false;
    let pendingCache: unknown;
    for (const block of message.content as Wire[]) {
      if (block?.type === 'thinking' && !(typeof block.signature === 'string' && block.signature.length > 0)) {
        messageChanged = true;
        changed = true;
        const text = typeof block.thinking === 'string' ? block.thinking : '';
        const cache = block.cache_control ?? pendingCache;
        pendingCache = undefined;
        if (text) {
          blocks.push({
            type: 'text',
            text,
            ...(cache ? { cache_control: cache } : {}),
          });
        } else if (cache) {
          if (blocks.length > 0 && !blocks[blocks.length - 1]!.cache_control) {
            blocks[blocks.length - 1] = { ...blocks[blocks.length - 1]!, cache_control: cache };
          } else {
            // Preserve the breakpoint onto the next surviving block of this
            // message (or the previous message if this turn turns empty).
            pendingCache = cache;
          }
        }
        continue;
      }
      if (pendingCache !== undefined && !block?.cache_control) {
        messageChanged = true;
        blocks.push({ ...block, cache_control: pendingCache });
        pendingCache = undefined;
      } else {
        if (block?.cache_control) pendingCache = undefined;
        blocks.push(block);
      }
    }
    if (!blocks.length) {
      changed = true;
      if (pendingCache !== undefined && rewritten.length > 0) {
        const prev = rewritten[rewritten.length - 1]!;
        const prevBlocks = toBlocks(prev.content);
        if (prevBlocks && prevBlocks.length > 0 && !prevBlocks[prevBlocks.length - 1]!.cache_control) {
          const updated = [...prevBlocks];
          updated[updated.length - 1] = { ...updated[updated.length - 1]!, cache_control: pendingCache };
          rewritten[rewritten.length - 1] = { ...prev, content: updated };
        }
      }
      continue;
    }
    const nextMsg = messageChanged ? { ...message, content: blocks } : message;
    const prev = rewritten[rewritten.length - 1];
    if (
      changed &&
      prev &&
      prev.role === nextMsg.role &&
      (nextMsg.role === 'user' || nextMsg.role === 'assistant')
    ) {
      const prevBlocks = toBlocks(prev.content);
      const nextBlocks = toBlocks(nextMsg.content);
      if (prevBlocks && nextBlocks) {
        rewritten[rewritten.length - 1] = { ...prev, content: [...prevBlocks, ...nextBlocks] };
        continue;
      }
    }
    rewritten.push(nextMsg);
  }

  let dropThinking = false;
  if (payload.thinking && payload.thinking.type !== 'disabled') {
    let lastAssistantIndex = -1;
    for (let i = rewritten.length - 1; i >= 0; i--) {
      if (rewritten[i]?.role === 'assistant') {
        lastAssistantIndex = i;
        break;
      }
    }
    if (lastAssistantIndex >= 0) {
      const assistantMsg = rewritten[lastAssistantIndex]!;
      const assistantBlocks = Array.isArray(assistantMsg.content) ? (assistantMsg.content as Wire[]) : [];
      const hasToolUse = assistantBlocks.some((b) => b?.type === 'tool_use');
      const trailing = rewritten.slice(lastAssistantIndex + 1);
      // Agent loops frequently attach `<system-reminder>` text blocks in the
      // same user message as `tool_result`; Anthropic still treats that turn
      // as a tool continuation and requires a signed thinking lead on the
      // assistant turn that issued the tool_use.
      const isToolContinuation = hasToolUse && trailing.length > 0 && trailing.every((m) =>
        m?.role === 'user' &&
        Array.isArray(m.content) &&
        m.content.length > 0 &&
        (m.content as Wire[]).some((b) => b?.type === 'tool_result'),
      );
      if (isToolContinuation) {
        const first = assistantBlocks[0];
        const validThinkingLead =
          (first?.type === 'thinking' && typeof first.signature === 'string' && first.signature.length > 0) ||
          first?.type === 'redacted_thinking';
        if (!validThinkingLead) dropThinking = true;
      }
    }
  }

  if (!changed && !dropThinking) return payload;
  if (dropThinking) {
    const { thinking: _dropped, ...rest } = payload;
    return { ...rest, messages: rewritten };
  }
  return { ...payload, messages: rewritten };
}

function usageFromWire(raw: unknown): Usage | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const usage = record(raw);
  const cached = usage.cache_read_input_tokens ?? 0;
  const write = usage.cache_creation_input_tokens ?? 0;
  const input = (usage.input_tokens ?? 0) + cached + write;
  const output = usage.output_tokens ?? 0;
  return {
    inputTokens: input,
    outputTokens: output,
    totalTokens: input + output,
    cachedInputTokens: cached,
    cacheWriteTokens: write,
    ...openCodeBalanceCost(usage),
    ...(usage.cache_creation?.ephemeral_5m_input_tokens !== undefined
      ? { cacheWrite5mTokens: usage.cache_creation.ephemeral_5m_input_tokens }
      : {}),
    ...(usage.cache_creation?.ephemeral_1h_input_tokens !== undefined
      ? { cacheWrite1hTokens: usage.cache_creation.ephemeral_1h_input_tokens }
      : {}),
    ...(usage.output_tokens_details?.thinking_tokens !== undefined
      ? { reasoningTokens: usage.output_tokens_details.thinking_tokens }
      : {}),
  };
}

/** Anthropic Messages response → Canonical IR, including signed thinking. */
export function anthropicResponseToIR(data: unknown): CanonicalResponse {
  const body = record(data);
  const output: OutputItem[] = [];
  for (const raw of Array.isArray(body.content) ? body.content : []) {
    const block = record(raw);
    if (block.type === 'tool_use') {
      const callId = upstreamToolCallId(block.id);
      output.push({
        type: 'tool_call', id: callId, callId,
        name: String(block.name ?? ''), arguments: normalizeToolArgumentsToString(block.input),
      });
    } else if (block.type === 'thinking' || block.type === 'redacted_thinking') {
      output.push({
        type: 'reasoning',
        ...(typeof block.thinking === 'string' ? { text: block.thinking } : {}),
        ...(typeof block.signature === 'string' ? { signature: block.signature } : {}),
        ...(typeof block.data === 'string' ? { encrypted: block.data } : {}),
        ...(typeof block.signature === 'string' || typeof block.data === 'string' ? { issuer: 'anthropic' as const } : {}),
        vendor: { anthropic: { blockType: block.type } },
      });
    } else {
      output.push({ type: 'message', role: 'assistant', content: [partFromWire(block)] });
    }
  }
  const reason = body.stop_reason === 'tool_use' ? 'tool_calls'
    : body.stop_reason === 'max_tokens' || body.stop_reason === 'model_context_window_exceeded' ? 'length'
      : body.stop_reason === 'refusal' ? 'content_filter' : 'stop';
  return {
    ...(typeof body.id === 'string' ? { id: body.id } : {}),
    ...(typeof body.model === 'string' ? { model: body.model } : {}),
    status: reason === 'length' || reason === 'content_filter' ? 'incomplete' : 'completed',
    reason,
    output,
    ...(body.usage ? { usage: usageFromWire(body.usage) } : {}),
    vendor: { anthropic: { stopReason: body.stop_reason ?? null, stopSequence: body.stop_sequence ?? null } },
  };
}

function stopReasonOf(response: CanonicalResponse): string {
  const native = response.vendor?.anthropic?.stopReason;
  if (typeof native === 'string') return native;
  if (response.reason === 'tool_calls' || response.output.some((item) => item.type === 'tool_call')) return 'tool_use';
  if (response.reason === 'length') return 'max_tokens';
  if (response.reason === 'content_filter') return 'refusal';
  return 'end_turn';
}

/**
 * Anthropic `error.type` for a canonical upstream error code. The canonical
 * event carries the upstream's own code (`rate_limit_error`,
 * `overloaded_error`, `insufficient_quota`, a numeric `429`, …) and flattening
 * every one of them to `api_error` makes a client that branches on the type
 * (Claude Code retries a `rate_limit_error`/`overloaded_error` differently) see
 * a plain server failure. Unknown and absent codes still answer `api_error`.
 */
import { anthropicWireErrorType as anthropicErrorType } from '../stream-error-classification.js';

/**
 * Anthropic's opening `usage` is a PLACEHOLDER, not a measurement: the carrier itself streams
 * `{input_tokens: 0, output_tokens: 0}` on `message_start` and the real numbers on
 * `message_delta`. The field is REQUIRED there, so a gateway that omits it makes the client
 * SDK dereference `event.usage.output_tokens` on `undefined` — a thrown stream, not a missing
 * optional detail. Used only when the upstream reported nothing, so the cache counters stay
 * absent (`usageToAnthropic` emits them only when defined) and no zero is claimed for them.
 */
const OPENING_USAGE: Usage = { inputTokens: 0, outputTokens: 0 };

function usageToAnthropic(usage: Usage, opening = false): Wire {
  const cached = usage.cachedInputTokens ?? 0;
  const written = usage.cacheWriteTokens ?? 0;
  return {
    input_tokens: Math.max(0, usage.inputTokens - cached - written),
    output_tokens: opening ? 0 : usage.outputTokens,
    ...(usage.cachedInputTokens !== undefined ? { cache_read_input_tokens: usage.cachedInputTokens } : {}),
    ...(usage.cacheWriteTokens !== undefined ? { cache_creation_input_tokens: usage.cacheWriteTokens } : {}),
    ...((usage.cacheWrite5mTokens !== undefined || usage.cacheWrite1hTokens !== undefined)
      ? {
        cache_creation: {
          ...(usage.cacheWrite5mTokens !== undefined ? { ephemeral_5m_input_tokens: usage.cacheWrite5mTokens } : {}),
          ...(usage.cacheWrite1hTokens !== undefined ? { ephemeral_1h_input_tokens: usage.cacheWrite1hTokens } : {}),
        },
      }
      : {}),
  };
}

/** Canonical IR → Anthropic Messages JSON, without a Chat response projection. */
export function canonicalToAnthropicResponse(response: CanonicalResponse, model: string): Wire {
  assertCanonicalResponseSupported(response, PROTOCOL);
  const content: Wire[] = [];
  for (const item of response.output) {
    if (item.type === 'message') {
      for (const part of item.content) content.push(partToWire(part));
    } else if (item.type === 'reasoning') {
      content.push(reasoningToWire(item));
    } else if (item.type === 'tool_call') {
      content.push({
        type: 'tool_use',
        id: projectCarrierCallId(item.callId ?? item.id, 64),
        name: item.name,
        input: toolCallArgumentsForResponseObject(item.arguments, PROTOCOL),
      });
    } else if (item.type === 'compaction') {
      // ADR-0050 §7: first-class compaction is a compile-time obligation — this
      // arm is unreachable in practice (validation rejects compaction for
      // foreign carriers first) but names the refusal here too.
      fail('output_item', 'Responses context compaction cannot be rendered on Anthropic output.');
    } else if (item.protocol === PROTOCOL) {
      content.push(record(item.payload));
    } else {
      fail('output_item', `Cannot convert ${item.protocol} output to Anthropic.`);
    }
  }
  if (content.length === 0) content.push({ type: 'text', text: '' });
  return {
    id: response.id ?? `msg_${crypto.randomBytes(12).toString('hex')}`,
    type: 'message',
    role: 'assistant',
    model,
    content,
    stop_reason: stopReasonOf(response),
    stop_sequence: response.vendor?.anthropic?.stopSequence ?? null,
    // Required by the carrier: absence crashes the SDK, so an upstream that reported no usage
    // yields the protocol's own zeroed opening object (ADR-0050 §2.5 scopes "omit" to carriers
    // where the field is optional).
    usage: usageToAnthropic(response.usage ?? OPENING_USAGE),
  };
}

/** Stateful IR-event → Anthropic SSE payload encoder for one client turn. */
export class AnthropicMessagesEventEncoder {
  private id = `msg_${crypto.randomBytes(12).toString('hex')}`;
  private model = '';
  private usage: Usage | undefined;
  private started = false;
  private terminal = false;
  private sawToolCall = false;
  private nextBlock = 0;
  private readonly blocks = new Map<string, number>();

  public encode(event: import('../types.js').StreamEvent, model: string, finalResponse?: CanonicalResponse): Wire[] {
    if (this.terminal) return [];
    assertCanonicalStreamEventSupported(event, PROTOCOL);
    if ((event.candidateIndex ?? 0) !== 0) return [];
    if (model) this.model = model;
    if (event.type === 'response.created') {
      // Reset per-attempt opening state when not yet started so a pre-commit
      // failover cannot inherit id/usage from an earlier failed candidate.
      if (!this.started) {
        this.id = event.id ?? `msg_${crypto.randomBytes(12).toString('hex')}`;
        this.usage = undefined;
      } else if (event.id) {
        this.id = event.id;
      }
      if (finalResponse) {
        this.usage = finalResponse.usage;
        return this.start();
      }
      // Hold `message_start` only across `response.created` so native Anthropic
      // streams (where `response.usage` follows immediately) still carry
      // `cache_read_input_tokens` on `message_start`. Any content event flushes
      // `message_start` immediately with zero added TTFT.
      return [];
    }
    if (event.type === 'response.usage') {
      this.usage = event.usage;
      return this.started ? [] : this.start();
    }
    return this.encodeReady(event, model, finalResponse);
  }

  private encodeReady(event: import('../types.js').StreamEvent, model: string, finalResponse?: CanonicalResponse): Wire[] {
    if (event.type === 'response.output_item.added') {
      const opening = this.start();
      if (event.item.type === 'tool_call') {
        this.sawToolCall = true;
        const block = this.blockFor(`item:${event.index}`, {
          type: 'tool_use', id: projectCarrierCallId(event.item.callId ?? event.item.id, 64), name: event.item.name, input: {},
        });
        opening.push(block);
      } else if (event.item.type === 'reasoning') {
        opening.push(this.blockFor(`item:${event.index}`, reasoningStart(event.item)));
      } else if (event.item.type === 'extension') {
        if (event.item.protocol === PROTOCOL) {
          opening.push(this.blockFor(`item:${event.index}`, record(event.item.payload)));
        } else {
          fail('output_item', `Cannot convert ${event.item.protocol} output to an Anthropic stream.`);
        }
      }
      return opening;
    }
    if (event.type === 'response.content_part.added') {
      const opening = this.start();
      const part = event.part.type === 'text' ? { type: 'text', text: '' } : partToWire(event.part);
      opening.push(this.blockFor(`part:${event.index}:${event.partIndex}`, part));
      return opening;
    }
    if (event.type === 'response.output_text.delta') {
      return [...this.start(), {
        type: 'content_block_delta', index: this.blockIndex(`part:${event.index}:${event.partIndex}`),
        delta: { type: 'text_delta', text: event.text },
      }];
    }
    if (event.type === 'response.output_text.annotation.added') {
      if (event.annotation.type !== 'extension' || event.annotation.protocol !== PROTOCOL) {
        fail('annotation', 'Anthropic streams require carrier-native citation payloads.');
      }
      return [...this.start(), {
        type: 'content_block_delta', index: this.blockIndex(`part:${event.index}:${event.partIndex}`),
        delta: { type: 'citations_delta', citation: event.annotation.payload },
      }];
    }
    if (event.type === 'response.reasoning.delta') {
      const key = `item:${event.index}`;
      // Cross-protocol reasoning items (e.g. OpenAI/DeepSeek Responses with
      // `encrypted_content` and empty initial text) have their opaque opening
      // stripped at the surface boundary when `dropOpaqueReasoning` is set, so
      // open the Anthropic thinking block lazily on the first non-empty delta.
      if (!this.blocks.has(key)) {
        if (!event.text) return [];
        const opening = this.start();
        opening.push(this.blockFor(key, { type: 'thinking', thinking: '' }));
        return [...opening, {
          type: 'content_block_delta', index: this.blockIndex(key),
          delta: { type: 'thinking_delta', thinking: event.text },
        }];
      }
      return [...this.start(), {
        type: 'content_block_delta', index: this.blockIndex(key),
        delta: { type: 'thinking_delta', thinking: event.text },
      }];
    }
    if (event.type === 'response.function_call.arguments.delta') {
      return [...this.start(), {
        type: 'content_block_delta', index: this.blockIndex(`item:${event.index}`),
        delta: { type: 'input_json_delta', partial_json: event.argumentsDelta },
      }];
    }
    if (event.type === 'response.content_part.done') {
      return this.stopBlock(`part:${event.index}:${event.partIndex}`);
    }
    if (event.type === 'response.output_item.done') {
      if (event.item.type === 'reasoning' && event.item.signature) {
        const index = this.blockIndex(`item:${event.index}`);
        return [
          { type: 'content_block_delta', index, delta: { type: 'signature_delta', signature: event.item.signature } },
          ...this.stopBlock(`item:${event.index}`),
        ];
      }
      return this.stopBlock(`item:${event.index}`);
    }
    if (event.type === 'response.completed' || event.type === 'response.incomplete' || event.type === 'response.failed') {
      if (this.terminal) return [];
      this.terminal = true;
      const reason = event.type === 'response.completed' ? undefined : event.reason;
      const effectiveReason = reason ?? (this.sawToolCall ? 'tool_calls' : undefined);
      const response: CanonicalResponse = finalResponse ?? {
        id: this.id, model: this.model || model, status: event.type === 'response.completed' ? 'completed'
          : event.type === 'response.incomplete' ? 'incomplete' : 'failed',
        ...(effectiveReason ? { reason: effectiveReason } : {}),
        ...(event.type === 'response.failed' && event.error ? { error: event.error } : {}),
        output: [], ...(this.usage ? { usage: this.usage } : {}),
      };
      if (event.type === 'response.failed') {
        return [{
          type: 'error',
          error: {
            type: anthropicErrorType(response.error?.code),
            message: response.error?.message ?? response.reason ?? 'Upstream stream failed.',
          },
        }];
      }
      // A finish/decoder gap can leave text/tool blocks open — close them so
      // message_stop is never preceded by an unfinished content_block_start.
      const dangling = [...this.blocks.entries()]
        .sort((a, b) => a[1] - b[1])
        .flatMap(([key]) => this.stopBlock(key));
      return [
        ...this.start(),
        ...dangling,
        {
          type: 'message_delta',
          delta: { stop_reason: stopReasonOf(response), stop_sequence: response.vendor?.anthropic?.stopSequence ?? null },
          // `MessageDeltaUsage` requires `output_tokens`; see OPENING_USAGE.
          usage: usageToAnthropic(response.usage ?? OPENING_USAGE),
        },
        { type: 'message_stop' },
      ];
    }
    if (event.type === 'error') {
      if (this.terminal) return [];
      this.terminal = true;
      return [{ type: 'error', error: { type: anthropicErrorType(event.code), message: event.message } }];
    }
    return [];
  }

  private start(): Wire[] {
    if (this.started) return [];
    this.started = true;
    return [{
      type: 'message_start',
      message: {
        id: this.id, type: 'message', role: 'assistant', model: this.model,
        content: [], stop_reason: null, stop_sequence: null,
        // Required by `Message.usage`; held until `response.usage` arrives so a native
        // Anthropic upstream still carries `cache_read_input_tokens` here.
        usage: usageToAnthropic(this.usage ?? OPENING_USAGE, true),
      },
    }];
  }

  private blockFor(key: string, content: Wire): Wire {
    const index = this.nextBlock++;
    this.blocks.set(key, index);
    return { type: 'content_block_start', index, content_block: content };
  }

  private blockIndex(key: string): number {
    const index = this.blocks.get(key);
    if (index === undefined) fail('stream_lifecycle', `Anthropic stream delta references an unopened block (${key}).`);
    return index;
  }

  private stopBlock(key: string): Wire[] {
    const index = this.blocks.get(key);
    if (index === undefined) return [];
    this.blocks.delete(key);
    return [{ type: 'content_block_stop', index }];
  }
}

function reasoningStart(item: Extract<OutputItem, { type: 'reasoning' }>): Wire {
  if (hasForeignSignature(item, PROTOCOL)) fail('reasoning_signature', foreignSignatureMessage(item, PROTOCOL));
  const redacted = item.vendor?.anthropic?.blockType === 'redacted_thinking' || (!item.text && item.encrypted);
  // Signature is delivered via `signature_delta` on output_item.done, never on
  // content_block_start (emitting it in both places duplicates the signature).
  return redacted
    ? { type: 'redacted_thinking', data: item.encrypted ?? '' }
    : { type: 'thinking', thinking: '' };
}

export { usageFromWire as anthropicUsageFromWire };

/**
 * The beta that authorizes an instruction AFTER the first user turn on the Messages wire.
 * Same token Claude Code 2.1.325 sends when it uses the feature (verified in the binary:
 * `mid_conversation_system` -> this literal).
 */
export const MID_CONVERSATION_SYSTEM_BETA = 'mid-conversation-system-2026-04-07';

/**
 * The beta that authorizes `clear_at` on a system entry — the expiry half of the same
 * feature (Claude Code 2.1.325 maps `mid_conversation_system_clear_at` to this literal).
 */
export const MID_CONVERSATION_SYSTEM_CLEAR_AT_BETA = 'mid-conversation-system-clear-at-2026-08-21';

/**
 * The `anthropic-beta` tokens this payload needs, read from the payload itself and never
 * from a config table: a standalone `system` turn inside `messages` needs the
 * mid-conversation beta, and any `clear_at` scope needs its expiry beta on top. Declaring
 * them per request rather than on every call this wire makes keeps a request that carries
 * neither from sending a token an Anthropic-compatible mirror may not recognize.
 */
export function requiredBetaTokens(payload: Record<string, any>): string[] {
  const messages = Array.isArray(payload.messages) ? payload.messages : [];
  const scopes = [...messages, ...(Array.isArray(payload.system) ? payload.system : [])];
  const betas: string[] = [];
  if (messages.some((message) => message?.role === 'system') || scopes.some((entry) => entry?.clear_at)) {
    betas.push(MID_CONVERSATION_SYSTEM_BETA);
  }
  if (scopes.some((entry) => entry?.clear_at)) betas.push(MID_CONVERSATION_SYSTEM_CLEAR_AT_BETA);
  return betas;
}
