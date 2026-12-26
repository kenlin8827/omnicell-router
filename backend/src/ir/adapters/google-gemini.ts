import type { ModelRegistration } from '../../config/types.js';
import { EFFORT_TO_BUDGET } from '../../types/router.js';
import { IrUnsupportedError } from '../errors.js';
import { resolveEffectiveCapabilities, type ModelCapabilityHints } from '../capabilities.js';
import { baseMimeType, documentContextText } from '../media.js';
import { toolResultOmittedMarker } from './tool-error.js';
import {
  normalizeToolArgumentsToString,
  toolCallArgumentsForRequestObject,
} from './tool-arguments.js';
import { upstreamToolCallId } from '../tool-identity.js';
import { foreignSignatureMessage, hasForeignSignature } from '../signature-issuer.js';
import { planSystemPlacement } from '../system-placement.js';
import type {
  CanonicalCandidate,
  CanonicalRequest,
  CanonicalResponse,
  ContentPart,
  OutputItem,
  Usage,
} from '../types.js';
import { assertCanonicalRequestSupported } from '../validate.js';

const PROTOCOL = 'google-gemini' as const;

type Wire = Record<string, any>;

export function record(value: unknown): Wire {
  return value && typeof value === 'object' ? value as Wire : {};
}

export function fail(code: string, message: string): never {
  throw new IrUnsupportedError(code, message, PROTOCOL);
}

const GEMINI_SCHEMA_ALLOWED_KEYS = new Set([
  'type', 'format', 'description', 'nullable', 'enum', 'items', 'properties',
  'required', 'anyOf', 'minItems', 'maxItems', 'minimum', 'maximum', 'minLength',
  'maxLength', 'pattern',
]);

function resolveSchemaRef(ref: string, root: Wire): Wire | undefined {
  if (!ref.startsWith('#/')) return undefined;
  const parts = ref.slice(2).split('/').map((s) => s.replace(/~1/g, '/').replace(/~0/g, '~'));
  let cur: unknown = root;
  for (const part of parts) {
    if (!cur || typeof cur !== 'object' || !Object.hasOwn(cur, part)) return undefined;
    cur = (cur as Wire)[part];
  }
  return cur && typeof cur === 'object' && !Array.isArray(cur) ? cur as Wire : undefined;
}

function isNullSchema(node: unknown): boolean {
  return Boolean(node && typeof node === 'object' && !Array.isArray(node) && (node as Wire).type === 'null');
}

/**
 * Normalize standard JSON Schema (MCP/OpenAI/Zod) into Gemini's Schema subset:
 * resolves local `#/$defs/*` `$ref`s, folds null union branches into `nullable`,
 * converts `const` to single-value `enum`, and drops unsupported keywords
 * (`$schema`, `additionalProperties`, `default`, `title`, etc.).
 */
function sanitizeGeminiSchema(raw: unknown): Wire {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { type: 'object', properties: {} };
  }
  const root = raw as Wire;
  const visit = (node: unknown, seenRefs: Set<string>): Wire => {
    if (!node || typeof node !== 'object' || Array.isArray(node)) return {};
    let source = node as Wire;
    if (typeof source.$ref === 'string') {
      const ref = source.$ref;
      if (!seenRefs.has(ref)) {
        const target = resolveSchemaRef(ref, root);
        if (target) {
          const nextSeen = new Set(seenRefs);
          nextSeen.add(ref);
          const resolved = visit(target, nextSeen);
          const { $ref: _ignored, ...rest } = source;
          if (Object.keys(rest).length === 0) return resolved;
          source = { ...resolved, ...rest };
        }
      }
    }
    const out: Wire = {};
    for (const key of Object.keys(source)) {
      if (!GEMINI_SCHEMA_ALLOWED_KEYS.has(key)) continue;
      out[key] = source[key];
    }
    if (source.const !== undefined && out.enum === undefined) {
      out.enum = [source.const];
    }
    if (Array.isArray(source.type)) {
      const nonNull = source.type.filter((t): t is string => typeof t === 'string' && t !== 'null');
      if (nonNull.length < source.type.length) out.nullable = true;
      if (nonNull.length === 1) {
        out.type = nonNull[0];
      } else if (nonNull.length > 1) {
        delete out.type;
        out.anyOf = nonNull.map((t) => ({ type: t }));
      } else {
        delete out.type;
      }
    } else if (source.type === 'null') {
      delete out.type;
      out.nullable = true;
    }
    if (Array.isArray(source.oneOf) && out.anyOf === undefined) {
      out.anyOf = source.oneOf;
    }
    if (Array.isArray(out.anyOf)) {
      const nonNullBranches = out.anyOf.filter((b: unknown) => !isNullSchema(b)).map((b: unknown) => visit(b, seenRefs));
      const hadNull = nonNullBranches.length < out.anyOf.length;
      if (hadNull) out.nullable = true;
      if (nonNullBranches.length === 1) {
        const single = nonNullBranches[0]!;
        delete out.anyOf;
        for (const [k, v] of Object.entries(single)) {
          if (out[k] === undefined) out[k] = v;
        }
      } else if (nonNullBranches.length > 1) {
        out.anyOf = nonNullBranches;
      } else {
        delete out.anyOf;
      }
    }
    if (out.properties && typeof out.properties === 'object' && !Array.isArray(out.properties)) {
      const props: Wire = {};
      for (const [k, v] of Object.entries(out.properties as Wire)) {
        props[k] = visit(v, seenRefs);
      }
      out.properties = props;
      if (Array.isArray(out.required)) {
        const filtered = out.required.filter((r: unknown): r is string => typeof r === 'string' && Object.hasOwn(props, r));
        if (filtered.length > 0) out.required = filtered;
        else delete out.required;
      }
    }
    if (out.items !== undefined) {
      if (Array.isArray(out.items)) {
        out.items = out.items.map((item: unknown) => visit(item, seenRefs));
      } else if (out.items && typeof out.items === 'object') {
        out.items = visit(out.items, seenRefs);
      }
    }
    return out;
  };
  return visit(root, new Set());
}

function parseToolResponseObject(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw as Record<string, unknown>;
  if (typeof raw !== 'string' || !raw.trim()) return {};
  try {
    const value: unknown = JSON.parse(raw);
    return value && typeof value === 'object' && !Array.isArray(value)
      ? value as Record<string, unknown>
      : { result: value };
  } catch {
    return { result: raw };
  }
}

function wrapToolResponse(raw: string): Record<string, unknown> {
  const parsed = parseToolResponseObject(raw);
  return Object.keys(parsed).length ? parsed : { result: 'ok' };
}

function parseVideoMetadata(raw: unknown): { startOffset?: string; endOffset?: string; fps?: number } | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const meta = record(raw);
  const startOffset = typeof meta.startOffset === 'string' ? meta.startOffset
    : typeof meta.start_offset === 'string' ? meta.start_offset : undefined;
  const endOffset = typeof meta.endOffset === 'string' ? meta.endOffset
    : typeof meta.end_offset === 'string' ? meta.end_offset : undefined;
  const fps = typeof meta.fps === 'number' && Number.isFinite(meta.fps) ? meta.fps : undefined;
  if (startOffset === undefined && endOffset === undefined && fps === undefined) return undefined;
  return {
    ...(startOffset !== undefined ? { startOffset } : {}),
    ...(endOffset !== undefined ? { endOffset } : {}),
    ...(fps !== undefined ? { fps } : {}),
  };
}

type GeminiMediaSource =
  | { kind: 'url'; url: string; mediaType?: string }
  | { kind: 'base64'; mediaType: string; data: string }
  | { kind: 'file'; fileId: string; mediaType?: string };

function sourceToWire(part: { source: GeminiMediaSource }): Wire {
  if (part.source.kind === 'base64') {
    return { inlineData: { mimeType: baseMimeType(part.source.mediaType), data: part.source.data } };
  }
  if (part.source.kind === 'url') {
    return {
      fileData: {
        fileUri: part.source.url,
        ...(part.source.mediaType ? { mimeType: baseMimeType(part.source.mediaType) } : {}),
      },
    };
  }
  return {
    fileData: {
      fileUri: part.source.fileId,
      ...(part.source.mediaType ? { mimeType: baseMimeType(part.source.mediaType) } : {}),
    },
  };
}

/**
 * Shared Gemini media part parser for inbound requests (`contents` +
 * `functionResponse.parts`), buffered responses and streaming chunks. Handles
 * both camelCase (`inlineData`/`fileData`/`videoMetadata`) and snake_case
 * (`inline_data`/`file_data`/`video_metadata`), and preserves `fileData.mimeType`
 * and `displayName`.
 */
export function geminiMediaPartFromWire(raw: unknown): ContentPart | undefined {
  const value = record(raw);
  const signature = typeof value.thoughtSignature === 'string' ? value.thoughtSignature : undefined;
  const displayName = typeof value.displayName === 'string' ? value.displayName
    : typeof value.display_name === 'string' ? value.display_name : undefined;
  const videoMetadata = parseVideoMetadata(value.videoMetadata ?? value.video_metadata);
  const inlineRaw = value.inlineData ?? value.inline_data;
  if (inlineRaw && typeof inlineRaw === 'object') {
    const inline = record(inlineRaw);
    if (typeof inline.data === 'string') {
      const mediaType = typeof inline.mimeType === 'string' ? inline.mimeType
        : typeof inline.mime_type === 'string' ? inline.mime_type : 'application/octet-stream';
      const inlineDisplayName = typeof inline.displayName === 'string' ? inline.displayName
        : typeof inline.display_name === 'string' ? inline.display_name : displayName;
      const kind = mediaType.startsWith('image/') ? 'image'
        : mediaType.startsWith('audio/') ? 'audio'
          : mediaType.startsWith('video/') ? 'video'
            : 'file';
      if (kind === 'video') {
        return {
          type: 'video',
          source: { kind: 'base64', mediaType, data: inline.data },
          ...(videoMetadata ? { videoMetadata } : {}),
          ...(signature ? { signature } : {}),
        };
      }
      if (kind === 'file') {
        return {
          type: 'file',
          source: { kind: 'base64', mediaType, data: inline.data },
          ...(inlineDisplayName ? { filename: inlineDisplayName } : {}),
          ...(signature ? { signature } : {}),
        };
      }
      return {
        type: kind,
        source: { kind: 'base64', mediaType, data: inline.data },
        ...(signature ? { signature } : {}),
      } as ContentPart;
    }
  }
  const fileRaw = value.fileData ?? value.file_data;
  if (fileRaw && typeof fileRaw === 'object') {
    const file = record(fileRaw);
    const fileUri = typeof file.fileUri === 'string' ? file.fileUri
      : typeof file.file_uri === 'string' ? file.file_uri : undefined;
    if (fileUri) {
      const mediaType = typeof file.mimeType === 'string' ? file.mimeType
        : typeof file.mime_type === 'string' ? file.mime_type : '';
      const fileDisplayName = typeof file.displayName === 'string' ? file.displayName
        : typeof file.display_name === 'string' ? file.display_name : displayName;
      const kind = mediaType.startsWith('image/') ? 'image'
        : mediaType.startsWith('audio/') ? 'audio'
          : mediaType.startsWith('video/') ? 'video'
            : 'file';
      const isGeminiFileApi = /^(?:https:\/\/generativelanguage\.googleapis\.com\/v\d(?:beta)?\/)?files\/[^/?#]+$/i.test(fileUri);
      const source = isGeminiFileApi
        ? { kind: 'file' as const, fileId: fileUri, issuer: 'google' as const, ...(mediaType ? { mediaType } : {}) }
        : { kind: 'url' as const, url: fileUri, ...(mediaType ? { mediaType } : {}) };
      if (kind === 'video') {
        return {
          type: 'video',
          source,
          ...(videoMetadata ? { videoMetadata } : {}),
          ...(signature ? { signature } : {}),
        };
      }
      if (kind === 'file') {
        return {
          type: 'file',
          source,
          ...(fileDisplayName ? { filename: fileDisplayName } : {}),
          ...(signature ? { signature } : {}),
        };
      }
      return {
        type: kind,
        source,
        ...(signature ? { signature } : {}),
      } as ContentPart;
    }
  }
  return undefined;
}

function partsToWire(parts: readonly ContentPart[]): Wire[] {
  const out: Wire[] = [];
  for (const part of parts) {
    if (part.type === 'file' && part.source.kind === 'content') {
      if (part.context) {
        out.push({ text: documentContextText(part.context, part.filename) });
      }
      out.push(...partsToWire(part.source.parts));
      continue;
    }
    if (part.type === 'file' && part.context) {
      out.push({ text: documentContextText(part.context, part.filename) });
    }
    out.push(partToWire(part));
  }
  return out;
}

export function partToWire(part: ContentPart): Wire {
  if (part.type === 'extension') {
    if (part.protocol !== PROTOCOL) fail('content_part', `Cannot convert ${part.protocol} content.`);
    return record(part.payload);
  }
  if (part.type === 'text') {
    return { text: part.text, ...(part.signature ? { thoughtSignature: part.signature } : {}) };
  }
  if (part.type === 'video') {
    return {
      ...sourceToWire(part),
      ...(part.videoMetadata ? { videoMetadata: { ...part.videoMetadata } } : {}),
      ...(part.signature ? { thoughtSignature: part.signature } : {}),
    };
  }
  if (part.type === 'image' || part.type === 'file' || part.type === 'audio') {
    if (part.source.kind === 'content' || part.source.kind === 'id') {
      fail('content_part', `Gemini cannot encode ${part.type} source kind '${part.source.kind}' directly.`);
    }
    return { ...sourceToWire(part as { source: GeminiMediaSource }), ...(part.signature ? { thoughtSignature: part.signature } : {}) };
  }
  fail('content_part', `Gemini cannot carry ${part.type} content.`);
}

function partFromWire(raw: unknown): { part?: ContentPart; reasoning?: string; reasoningSignature?: string; call?: OutputItem } {
  const value = record(raw);
  if (value.functionCall) {
    const call = record(value.functionCall);
    // A vendor id wins when the schema carries one (newer Gemini v1beta has `functionCall.id`);
    // otherwise the call is named here, in the ONE mint namespace, so the outbound carriers get
    // a correlation id that is already inside their shape budget.
    const id = upstreamToolCallId(typeof call.id === 'string' ? call.id : undefined);
    return {
      call: {
        type: 'tool_call', id, callId: id,
        name: String(call.name ?? ''), arguments: normalizeToolArgumentsToString(call.args),
        ...(typeof value.thoughtSignature === 'string' ? { signature: value.thoughtSignature, issuer: 'google' as const } : {}),
      },
    };
  }
  if (typeof value.text === 'string') {
    if (value.thought === true) {
      return {
        reasoning: value.text,
        ...(typeof value.thoughtSignature === 'string' ? { reasoningSignature: value.thoughtSignature } : {}),
      };
    }
    return {
      part: {
        type: 'text', text: value.text,
        ...(typeof value.thoughtSignature === 'string' ? { signature: value.thoughtSignature } : {}),
      },
    };
  }
  const media = geminiMediaPartFromWire(raw);
  if (media) return { part: media };
  return { part: { type: 'extension', protocol: PROTOCOL, payload: raw } };
}

/** Canonical IR → Gemini generateContent request. */
export function canonicalToGooglePayload(ir: CanonicalRequest, model: ModelRegistration): Wire {
  assertCanonicalRequestSupported(ir, PROTOCOL, { model: model as ModelCapabilityHints });
  const caps = resolveEffectiveCapabilities(PROTOCOL, model as ModelCapabilityHints);
  const nameByCall = new Map<string, string>();
  for (const item of ir.input) if (item.type === 'tool_call') nameByCall.set(item.callId ?? item.id, item.name);
  const contents: Wire[] = [];
  let pendingRole: 'user' | 'model' | undefined;
  let pendingParts: Wire[] = [];
  const flush = (): void => {
    if (!pendingRole || !pendingParts.length) {
      pendingRole = undefined;
      pendingParts = [];
      return;
    }
    contents.push({ role: pendingRole, parts: pendingParts });
    pendingRole = undefined;
    pendingParts = [];
  };
  const append = (role: 'user' | 'model', parts: Wire[]): void => {
    if (!parts.length) return;
    if (pendingRole !== role) flush();
    pendingRole = role;
    pendingParts.push(...parts);
  };
  for (const item of ir.input) {
    if (item.type === 'message') {
      if (item.role === 'system' || item.role === 'developer') continue;
      append(item.role === 'assistant' ? 'model' : 'user', partsToWire(item.content));
    } else if (item.type === 'reasoning') {
      if (item.encrypted) fail('reasoning_signature', 'Gemini reasoning replay cannot carry encrypted OpenAI/Anthropic thought blobs.');
      if (hasForeignSignature(item, PROTOCOL)) fail('reasoning_signature', foreignSignatureMessage(item, PROTOCOL));
      if (item.text || item.signature) {
        append('model', [{
          text: item.text ?? '',
          thought: true,
          ...(item.signature ? { thoughtSignature: item.signature } : {}),
        }]);
      }
    } else if (item.type === 'tool_call') {
      if (hasForeignSignature(item, PROTOCOL)) fail('tool_call_signature', foreignSignatureMessage(item, PROTOCOL));
      append('model', [{
        functionCall: { name: item.name, args: toolCallArgumentsForRequestObject(item) },
        ...(item.signature ? { thoughtSignature: item.signature } : {}),
      }]);
    } else if (item.type === 'tool_result') {
      // Non-text parts degrade in band ('[<kind> omitted]', tool-error.ts) — the
      // `functionResponse.response` slot carries text/JSON only
      // (`toolResultContent: 'text-only'`), while the wire-level `parts` table
      // admitted image/file/audio, so refusing here was the gate/encoder
      // divergence ADR-0054 §4 names (same class as the 2026-12-15
      // Anthropic-protocol tool-result-image 400s). The gate now admits every
      // non-text part on a text-only tool-result slot; the count stays visible
      // and the payload does not travel.
      const name = nameByCall.get(item.callId);
      if (!name) fail('tool_call_pairing', `No Gemini function call found for tool result "${item.callId}".`);
      if (caps.toolResultContent === 'native') {
        const textChunks: string[] = [];
        const mediaParts: Wire[] = [];
        const collectToolPart = (part: ContentPart): void => {
          if (part.type === 'text') {
            textChunks.push(part.text);
            return;
          }
          if (part.type === 'file' && part.source.kind === 'content') {
            if (part.context) textChunks.push(documentContextText(part.context, part.filename));
            for (const nested of part.source.parts) collectToolPart(nested);
            return;
          }
          if (part.type === 'image' || part.type === 'file' || part.type === 'audio' || part.type === 'video') {
            if (part.type === 'file' && part.context) {
              textChunks.push(documentContextText(part.context, part.filename));
            }
            if (part.source.kind === 'id') {
              textChunks.push(toolResultOmittedMarker(part));
              return;
            }
            const wireMedia: Wire = sourceToWire(part as { source: GeminiMediaSource });
            if (part.type === 'file' && part.filename) wireMedia.displayName = part.filename;
            if (part.type === 'video' && part.videoMetadata) wireMedia.videoMetadata = { ...part.videoMetadata };
            mediaParts.push(wireMedia);
            return;
          }
          textChunks.push(toolResultOmittedMarker(part));
        };
        for (const part of item.content) collectToolPart(part);
        const text = textChunks.join('\n');
        append('user', [{
          functionResponse: {
            name,
            response: item.isError ? { error: text } : wrapToolResponse(text),
            ...(mediaParts.length > 0 ? { parts: mediaParts } : {}),
          },
        }]);
        continue;
      }
      const text = item.content.map((part) => part.type === 'text' ? part.text : toolResultOmittedMarker(part)).join('\n');
      append('user', [{
        functionResponse: {
          name,
          // 'inband' tier: a failed result renders as an error-shaped
          // functionResponse, never through the {result:'ok'} fallback.
          response: item.isError ? { error: text } : wrapToolResponse(text),
        },
      }]);
    } else {
      fail('input_item', 'Gemini cannot resolve item references or foreign extension items.');
    }
  }
  flush();
  // Gemini has ONE prompt-level `systemInstruction` slot and no system turn inside
  // `contents`, so leading and mid instructions both fold into it (a documented
  // degradation, never a silent drop of live content). An instruction whose `clear_at`
  // scope has already passed is still not replayed: it expired with its turn.
  const expiredSystem = planSystemPlacement(ir.input).expired;
  const systemText = [ir.instructions, ...ir.input.flatMap((item) => item.type === 'message' && (item.role === 'system' || item.role === 'developer') && !expiredSystem.includes(item)
    ? [item.content.map((part) => part.type === 'text' ? part.text : fail('system_part', 'Gemini system instructions carry text only.')).join('\n\n')]
    : [])].filter(Boolean).join('\n\n');
  const generation: Wire = {};
  const params = ir.generation;
  if (params?.maxOutputTokens !== undefined) generation.maxOutputTokens = params.maxOutputTokens;
  if (params?.temperature !== undefined && model.temperature !== false) generation.temperature = params.temperature;
  if (params?.topP !== undefined) generation.topP = params.topP;
  if (params?.topK !== undefined) generation.topK = params.topK;
  if (params?.stop?.length) generation.stopSequences = params.stop;
  if (params?.seed !== undefined) generation.seed = params.seed;
  if (params?.presencePenalty !== undefined) generation.presencePenalty = params.presencePenalty;
  if (params?.frequencyPenalty !== undefined) generation.frequencyPenalty = params.frequencyPenalty;
  if (ir.n !== undefined) generation.candidateCount = ir.n;
  if (ir.text?.format?.type === 'json_object') generation.responseMimeType = 'application/json';
  if (ir.text?.format?.type === 'json_schema') {
    generation.responseMimeType = 'application/json';
    generation.responseSchema = sanitizeGeminiSchema(ir.text.format.schema);
  }
  if (ir.outputModalities?.length) {
    generation.responseModalities = ir.outputModalities.map((m) => m.toUpperCase());
  }
  const googleVendor = ir.vendor?.[PROTOCOL];
  if (googleVendor?.speechConfig && typeof googleVendor.speechConfig === 'object') {
    generation.speechConfig = googleVendor.speechConfig;
  } else if (ir.audioOutput?.voice) {
    generation.speechConfig = {
      voiceConfig: {
        prebuiltVoiceConfig: {
          voiceName: ir.audioOutput.voice,
        },
      },
    };
  }
  if (googleVendor?.imageConfig && typeof googleVendor.imageConfig === 'object') {
    generation.imageConfig = googleVendor.imageConfig;
  }
  const effort = ir.reasoning?.effort;
  if (ir.reasoning?.budgetTokens !== undefined && ir.reasoning.budgetTokens >= 0) {
    generation.thinkingConfig = {
      thinkingBudget: ir.reasoning.budgetTokens,
      includeThoughts: ir.reasoning.budgetTokens > 0,
    };
  } else if (effort && effort !== 'none') {
    generation.thinkingConfig = { thinkingBudget: EFFORT_TO_BUDGET[effort], includeThoughts: true };
  }
  if (googleVendor?.includeThoughts !== undefined) {
    generation.thinkingConfig = { ...generation.thinkingConfig, includeThoughts: googleVendor.includeThoughts };
  }
  const declarations = ir.tools?.map((tool) => {
    if (tool.type !== 'function') fail('tool_type', `Gemini carries function declarations only, not ${tool.type}.`);
    return {
      name: tool.function.name,
      ...(tool.function.description !== undefined ? { description: tool.function.description } : {}),
      parameters: sanitizeGeminiSchema(tool.function.parameters),
    };
  });
  const allowedChoice = ir.toolChoice?.type === 'allowed' ? ir.toolChoice : undefined;
  const allowedNames = allowedChoice?.tools
    ?.filter((entry): entry is { type: 'function'; name: string } => entry.type === 'function')
    .map((entry) => entry.name);
  const mode = ir.toolChoice?.type === 'none' ? 'NONE'
    : ir.toolChoice?.type === 'required' || ir.toolChoice?.type === 'function'
      || (allowedChoice && allowedChoice.mode === 'required') ? 'ANY'
      : ir.toolChoice?.type === 'auto' || allowedChoice ? 'AUTO' : undefined;
  if (ir.toolChoice && !mode) fail('tool_choice', `Gemini cannot express ${ir.toolChoice.type}.`);
  const functionNames = ir.toolChoice?.type === 'function'
    ? [ir.toolChoice.name]
    : allowedNames?.length ? allowedNames : undefined;
  return {
    contents,
    ...(googleVendor?.safetySettings !== undefined ? { safetySettings: googleVendor.safetySettings } : {}),
    ...(systemText ? { systemInstruction: { parts: [{ text: systemText }] } } : {}),
    ...(Object.keys(generation).length ? { generationConfig: generation } : {}),
    ...(declarations?.length ? { tools: [{ functionDeclarations: declarations }] } : {}),
    ...(mode ? {
      toolConfig: {
        functionCallingConfig: {
          mode,
          ...(functionNames ? { allowedFunctionNames: functionNames } : {}),
        },
      },
    } : {}),
  };
}

export function audioTokens(raw: unknown): number | undefined {
  if (!Array.isArray(raw)) return undefined;
  const total = raw.reduce((sum, entry) => {
    const detail = record(entry);
    return detail.modality === 'AUDIO' && typeof detail.tokenCount === 'number' ? sum + detail.tokenCount : sum;
  }, 0);
  return total > 0 ? total : undefined;
}

export function usageFromWire(raw: unknown): Usage | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const usage = record(raw);
  const audioInputTokens = audioTokens(usage.promptTokensDetails);
  const audioOutputTokens = audioTokens(usage.candidatesTokensDetails);
  return {
    inputTokens: usage.promptTokenCount ?? 0,
    outputTokens: usage.candidatesTokenCount ?? 0,
    ...(usage.totalTokenCount !== undefined ? { totalTokens: usage.totalTokenCount } : {}),
    ...(usage.cachedContentTokenCount !== undefined ? { cachedInputTokens: usage.cachedContentTokenCount } : {}),
    ...(usage.thoughtsTokenCount !== undefined ? { reasoningTokens: usage.thoughtsTokenCount } : {}),
    ...(audioInputTokens !== undefined ? { audioInputTokens } : {}),
    ...(audioOutputTokens !== undefined ? { audioOutputTokens } : {}),
  };
}

/** Gemini generateContent response → Canonical IR. All candidates are retained. */
export function googleResponseToIR(data: unknown): CanonicalResponse {
  const body = record(data);
  const rawCandidates = Array.isArray(body.candidates) ? body.candidates : [];
  if (!rawCandidates.length) {
    const blocked = record(body.promptFeedback);
    return {
      status: 'incomplete', reason: 'content_filter', output: [],
      ...(body.usageMetadata ? { usage: usageFromWire(body.usageMetadata) } : {}),
      vendor: { google: { blockReason: blocked.blockReason ?? 'EMPTY_CANDIDATES' } },
    };
  }
  const candidates = rawCandidates.map((raw, index): CanonicalCandidate => {
    const candidate = record(raw);
    const output: OutputItem[] = [];
    for (const rawPart of record(candidate.content).parts ?? []) {
      const converted = partFromWire(rawPart);
      if (converted.call) output.push(converted.call);
      if (converted.reasoning !== undefined) {
        output.push({
          type: 'reasoning',
          text: converted.reasoning,
          ...(converted.reasoningSignature ? { signature: converted.reasoningSignature, issuer: 'google' as const } : {}),
        });
      }
      if (converted.part) output.push({ type: 'message', role: 'assistant', content: [converted.part] });
    }
    const metadata = {
      ...(candidate.groundingMetadata !== undefined ? { groundingMetadata: candidate.groundingMetadata } : {}),
      ...(candidate.logprobsResult !== undefined ? { logprobsResult: candidate.logprobsResult } : {}),
    };
    if (Object.keys(metadata).length) {
      output.push({ type: 'extension', protocol: PROTOCOL, payload: { type: 'candidate_metadata', ...metadata } });
    }
    const reason = googleFinishReason(candidate.finishReason, output.some((item) => item.type === 'tool_call'));
    return {
      index: typeof candidate.index === 'number' ? candidate.index : index,
      status: reason === 'length' || reason === 'content_filter' ? 'incomplete' : 'completed',
      reason,
      output,
    };
  });
  const primary = candidates[0]!;
  return {
    id: `google-${Date.now()}`,
    createdAt: Math.floor(Date.now() / 1000),
    status: primary.status,
    reason: primary.reason,
    output: primary.output,
    ...(candidates.length > 1 ? { candidates } : {}),
    ...(body.usageMetadata ? { usage: usageFromWire(body.usageMetadata) } : {}),
  };
}

const GOOGLE_CONTENT_FILTER_REASONS: Readonly<Record<string, true>> = {
  SAFETY: true,
  RECITATION: true,
  PROHIBITED_CONTENT: true,
  BLOCKLIST: true,
  SPII: true,
  IMAGE_SAFETY: true,
};

/** ONE Gemini finishReason → canonical stop-reason mapping for buffered and streamed responses. */
export function googleFinishReason(
  finishReason: string | undefined,
  hasToolCall: boolean,
): 'tool_calls' | 'length' | 'content_filter' | 'stop' {
  if (finishReason === 'MAX_TOKENS') return 'length';
  if (finishReason && GOOGLE_CONTENT_FILTER_REASONS[finishReason] === true) return 'content_filter';
  if (hasToolCall) return 'tool_calls';
  return 'stop';
}

export { usageFromWire as googleUsageFromWire };
