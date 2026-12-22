import crypto from 'node:crypto';
import { EFFORT_LADDER, type ReasoningEffort } from '../../types/router.js';
import { canonicalToolArgs } from '../tool-identity.js';
import { foreignSignatureMessage, hasForeignSignature } from '../signature-issuer.js';
import {
  assertCanonicalResponseSupported,
  assertCanonicalStreamEventSupported,
} from '../validate.js';
import type {
  CanonicalCandidate,
  CanonicalRequest,
  CanonicalResponse,
  ContentPart,
  GenerationParams,
  InputItem,
  OutputItem,
  ReasoningParams,
  StreamEvent,
  TextConfig,
  ToolChoice,
  ToolDef,
  Usage,
} from '../types.js';
import { fail, parseToolArguments, partToWire, record } from './google-gemini.js';

const PROTOCOL = 'google-gemini' as const;
type Wire = Record<string, any>;

function geminiDeterministicCallId(key: string, ordinal: number): string {
  const digest = crypto.createHash('sha256').update(`${key}\u0000${ordinal}`).digest('hex').slice(0, 24);
  return `call_${digest}`;
}

function geminiSystemText(raw: unknown): string {
  if (typeof raw === 'string') return raw;
  const value = record(raw);
  const parts = Array.isArray(value.parts) ? value.parts : [];
  return parts.map((part) => {
    const p = record(part);
    if (typeof p.text === 'string') return p.text;
    return fail('system_part', 'Gemini system instructions carry text only.');
  }).filter((text) => text.length > 0).join('\n\n');
}

function geminiToolResultText(response: unknown): { text: string; isError: boolean } {
  if (response && typeof response === 'object' && !Array.isArray(response)) {
    const keys = Object.keys(response as Record<string, unknown>);
    if (keys.length === 1 && keys[0] === 'error') {
      const value = (response as Record<string, unknown>).error;
      return { text: typeof value === 'string' ? value : JSON.stringify(value ?? ''), isError: true };
    }
    if (keys.length === 1 && keys[0] === 'result') {
      const value = (response as Record<string, unknown>).result;
      return { text: typeof value === 'string' ? value : JSON.stringify(value ?? ''), isError: false };
    }
    return { text: JSON.stringify(response), isError: false };
  }
  if (typeof response === 'string') return { text: response, isError: false };
  if (response === undefined || response === null) return { text: '', isError: false };
  return { text: JSON.stringify(response), isError: false };
}

export interface GoogleRequestParseContext {
  model?: string;
  stream?: boolean;
}

/** Gemini generateContent request → Canonical IR. */
export function googleRequestToIR(data: unknown, context: GoogleRequestParseContext = {}): CanonicalRequest {
  const body = record(data);
  const rawContents = body.contents;
  if (!Array.isArray(rawContents) || rawContents.length === 0) {
    fail('contents', 'Invalid request: "contents" array is required.');
  }
  const model = context.model?.trim() || (typeof body.model === 'string' && body.model.trim()) || 'auto';
  const stream = context.stream !== undefined ? context.stream : body.stream === true;
  const input: InputItem[] = [];
  let pendingRole: 'user' | 'assistant' | undefined;
  let pendingParts: ContentPart[] = [];
  const flushMessage = (): void => {
    if (!pendingRole || pendingParts.length === 0) {
      pendingRole = undefined;
      pendingParts = [];
      return;
    }
    input.push({ type: 'message', role: pendingRole, content: pendingParts });
    pendingRole = undefined;
    pendingParts = [];
  };
  const appendPart = (role: 'user' | 'assistant', part: ContentPart): void => {
    if (pendingRole !== role) flushMessage();
    pendingRole = role;
    pendingParts.push(part);
  };

  const callOrdinals = new Map<string, number>();
  const orphanOrdinals = new Map<string, number>();
  const pendingCalls: Array<{ id: string; name: string; wireId?: string }> = [];
  const callIdByWireId = new Map<string, string>();

  for (const rawContent of rawContents) {
    const content = record(rawContent);
    const rawRole = typeof content.role === 'string' ? content.role.toLowerCase() : 'user';
    const role: 'user' | 'assistant' | 'system' | 'developer' =
      rawRole === 'model' || rawRole === 'assistant' ? 'assistant'
        : rawRole === 'system' ? 'system'
          : rawRole === 'developer' ? 'developer'
            : rawRole === 'user' || rawRole === 'function' || rawRole === 'tool' ? 'user'
              : fail('role', `Unsupported Gemini content role '${String(content.role)}'.`);
    const rawParts = content.parts;
    if (!Array.isArray(rawParts)) fail('parts', 'Invalid request: Gemini content "parts" must be an array.');
    if (role === 'system' || role === 'developer') {
      flushMessage();
      const parts: ContentPart[] = [];
      for (const rawPart of rawParts) {
        const part = record(rawPart);
        if (typeof part.text === 'string') parts.push({ type: 'text', text: part.text });
        else fail('system_part', 'Gemini system/developer instructions carry text only.');
      }
      // Emit IN PLACE so planSystemPlacement classifies leading vs mid-conversation by
      // the client's index; hoisting to the front would turn a turn-scoped rule permanent
      // (ADR-0051). Never downgraded to a user turn (prompt integrity).
      if (parts.length > 0) input.push({ type: 'message', role, content: parts });
      continue;
    }
    for (const rawPart of rawParts) {
      const part = record(rawPart);
      const thoughtSignature = typeof part.thoughtSignature === 'string' ? part.thoughtSignature : undefined;
      const functionCall = part.functionCall ?? part.function_call;
      const functionResponse = part.functionResponse ?? part.function_response;
      if (part.thought === true) {
        flushMessage();
        const text = typeof part.text === 'string' ? part.text : '';
        if (text.length > 0 || thoughtSignature) {
          input.push({
            type: 'reasoning',
            text,
            ...(thoughtSignature ? { signature: thoughtSignature, issuer: 'google' as const } : {}),
          });
        }
        continue;
      }
      if (functionCall !== undefined) {
        flushMessage();
        const call = record(functionCall);
        const name = typeof call.name === 'string' ? call.name : '';
        if (!name) fail('function_call', 'Gemini functionCall requires a name.');
        const args = call.args && typeof call.args === 'object' && !Array.isArray(call.args) ? call.args : {};
        const argumentsJson = JSON.stringify(args);
        const key = `${name}\u0000${canonicalToolArgs(argumentsJson)}`;
        const ordinal = callOrdinals.get(key) ?? 0;
        callOrdinals.set(key, ordinal + 1);
        const id = geminiDeterministicCallId(key, ordinal);
        const wireId = typeof call.id === 'string' ? call.id : undefined;
        if (wireId) callIdByWireId.set(wireId, id);
        pendingCalls.push({ id, name, ...(wireId ? { wireId } : {}) });
        input.push({
          type: 'tool_call',
          id,
          callId: id,
          name,
          arguments: argumentsJson,
          ...(thoughtSignature ? { signature: thoughtSignature, issuer: 'google' as const } : {}),
        });
        continue;
      }
      if (functionResponse !== undefined) {
        flushMessage();
        const response = record(functionResponse);
        const name = typeof response.name === 'string' ? response.name : '';
        if (!name) fail('function_response', 'Gemini functionResponse requires a name.');
        const wireId = typeof response.id === 'string' ? response.id : undefined;
        let callId: string | undefined;
        if (wireId && callIdByWireId.has(wireId)) {
          callId = callIdByWireId.get(wireId);
          // Consume the matched call so a later same-name response without an id
          // cannot re-pair to this already-answered call (duplicate callId).
          const consumed = pendingCalls.findIndex((entry) => entry.id === callId);
          if (consumed >= 0) pendingCalls.splice(consumed, 1);
        }
        if (!callId) {
          const index = pendingCalls.findIndex((entry) => entry.name === name
            && (wireId === undefined || entry.wireId === undefined || entry.wireId === wireId));
          if (index >= 0) {
            callId = pendingCalls[index]!.id;
            pendingCalls.splice(index, 1);
          }
        }
        if (!callId) {
          const key = `orphan:${name}`;
          const ordinal = orphanOrdinals.get(key) ?? 0;
          orphanOrdinals.set(key, ordinal + 1);
          callId = geminiDeterministicCallId(key, ordinal);
        }
        const result = geminiToolResultText(response.response);
        input.push({
          type: 'tool_result',
          callId,
          content: [{ type: 'text', text: result.text }],
          ...(result.isError ? { isError: true } : {}),
        });
        continue;
      }
      if (typeof part.text === 'string') {
        appendPart(role === 'assistant' ? 'assistant' : 'user', {
          type: 'text',
          text: part.text,
          ...(thoughtSignature ? { signature: thoughtSignature } : {}),
        });
        continue;
      }
      if (part.inlineData || part.inline_data) {
        const inline = record(part.inlineData ?? part.inline_data);
        if (typeof inline.data === 'string') {
          const mediaType = typeof inline.mimeType === 'string' ? inline.mimeType
            : typeof inline.mime_type === 'string' ? inline.mime_type : 'application/octet-stream';
          const kind = mediaType.startsWith('image/') ? 'image' : mediaType.startsWith('audio/') ? 'audio' : 'file';
          appendPart(role === 'assistant' ? 'assistant' : 'user', {
            type: kind,
            source: { kind: 'base64', mediaType, data: inline.data },
            ...(thoughtSignature ? { signature: thoughtSignature } : {}),
          } as ContentPart);
          continue;
        }
      }
      if (part.fileData || part.file_data) {
        const file = record(part.fileData ?? part.file_data);
        const fileUri = typeof file.fileUri === 'string' ? file.fileUri
          : typeof file.file_uri === 'string' ? file.file_uri : undefined;
        if (fileUri) {
          const mediaType = typeof file.mimeType === 'string' ? file.mimeType
            : typeof file.mime_type === 'string' ? file.mime_type : '';
          const kind = mediaType.startsWith('image/') ? 'image' : mediaType.startsWith('audio/') ? 'audio' : 'file';
          const targetRole = role === 'assistant' ? 'assistant' : 'user';
          if (kind === 'audio') {
            appendPart(targetRole, {
              type: 'audio',
              source: { kind: 'url', url: fileUri },
              ...(thoughtSignature ? { signature: thoughtSignature } : {}),
            });
          } else {
            appendPart(targetRole, {
              type: kind,
              source: { kind: 'url', url: fileUri },
              ...(thoughtSignature ? { signature: thoughtSignature } : {}),
            } as ContentPart);
          }
          continue;
        }
      }
      appendPart(role === 'assistant' ? 'assistant' : 'user', {
        type: 'extension',
        protocol: PROTOCOL,
        payload: rawPart,
      });
    }
    flushMessage();
  }

  const instructionsRaw = body.systemInstruction ?? body.system_instruction;
  const instructions = instructionsRaw !== undefined ? geminiSystemText(instructionsRaw) : undefined;

  let tools: ToolDef[] | undefined;
  if (body.tools !== undefined) {
    if (!Array.isArray(body.tools)) fail('tools', 'Invalid request: Gemini "tools" must be an array.');
    const out: ToolDef[] = [];
    for (const rawTool of body.tools) {
      const tool = record(rawTool);
      const declarationsRaw = tool.functionDeclarations ?? tool.function_declarations;
      if (declarationsRaw !== undefined) {
        if (!Array.isArray(declarationsRaw)) fail('tools', 'Gemini functionDeclarations must be an array.');
        for (const rawDeclaration of declarationsRaw) {
          const declaration = record(rawDeclaration);
          const name = typeof declaration.name === 'string' ? declaration.name.trim() : '';
          if (!name) fail('tools', 'Gemini functionDeclaration requires a name.');
          const parametersRaw = declaration.parameters ?? declaration.parametersJsonSchema ?? declaration.parameters_json_schema;
          const parameters = parametersRaw && typeof parametersRaw === 'object' && !Array.isArray(parametersRaw)
            ? parametersRaw as Record<string, unknown>
            : { type: 'object', properties: {} };
          out.push({
            type: 'function',
            function: {
              name,
              ...(typeof declaration.description === 'string' ? { description: declaration.description } : {}),
              parameters,
            },
          });
        }
      }
      for (const [key, value] of Object.entries(tool)) {
        if (key === 'functionDeclarations' || key === 'function_declarations') continue;
        out.push({ type: 'builtin', kind: key, config: record(value) });
      }
    }
    if (out.length > 0) tools = out;
  }

  let toolChoice: ToolChoice | undefined;
  if (body.toolConfig !== undefined || body.tool_config !== undefined) {
    const toolConfig = record(body.toolConfig ?? body.tool_config);
    const calling = record(toolConfig.functionCallingConfig ?? toolConfig.function_calling_config);
    if (typeof calling.mode === 'string') {
      const mode = calling.mode.toUpperCase();
      if (mode === 'AUTO') toolChoice = { type: 'auto' };
      else if (mode === 'NONE') toolChoice = { type: 'none' };
      else if (mode === 'ANY' || mode === 'VALIDATED') {
        const namesRaw = calling.allowedFunctionNames ?? calling.allowed_function_names;
        const names = Array.isArray(namesRaw)
          ? namesRaw.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0)
          : [];
        if (names.length === 0) toolChoice = { type: 'required' };
        else if (names.length === 1) toolChoice = { type: 'function', name: names[0]! };
        else toolChoice = {
          type: 'allowed',
          mode: 'required',
          tools: names.map((name) => ({ type: 'function' as const, name })),
        };
      } else {
        fail('tool_choice', `Unsupported Gemini function calling mode '${String(calling.mode)}'.`);
      }
    }
  }

  const generationRaw = body.generationConfig ?? body.generation_config;
  const gen = record(generationRaw);
  const generation: GenerationParams = {};
  const numberField = (key: string, aliases: string[] = []): number | undefined => {
    for (const name of [key, ...aliases]) {
      if (typeof gen[name] === 'number' && Number.isFinite(gen[name])) return gen[name];
    }
    return undefined;
  };
  const temperature = numberField('temperature');
  if (temperature !== undefined) generation.temperature = temperature;
  const topP = numberField('topP', ['top_p']);
  if (topP !== undefined) generation.topP = topP;
  const topK = numberField('topK', ['top_k']);
  if (topK !== undefined) generation.topK = topK;
  const maxOutputTokens = numberField('maxOutputTokens', ['max_output_tokens']);
  if (maxOutputTokens !== undefined) generation.maxOutputTokens = maxOutputTokens;
  const seed = numberField('seed');
  if (seed !== undefined) generation.seed = seed;
  const presencePenalty = numberField('presencePenalty', ['presence_penalty']);
  if (presencePenalty !== undefined) generation.presencePenalty = presencePenalty;
  const frequencyPenalty = numberField('frequencyPenalty', ['frequency_penalty']);
  if (frequencyPenalty !== undefined) generation.frequencyPenalty = frequencyPenalty;
  const stopRaw = gen.stopSequences ?? gen.stop_sequences;
  if (Array.isArray(stopRaw)) {
    const stop = stopRaw.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0);
    if (stop.length) generation.stop = stop;
  } else if (typeof stopRaw === 'string' && stopRaw.length > 0) {
    generation.stop = [stopRaw];
  }

  let text: TextConfig | undefined;
  const mimeRaw = gen.responseMimeType ?? gen.response_mime_type;
  const schemaRaw = gen.responseSchema ?? gen.response_schema ?? gen.responseJsonSchema ?? gen.response_json_schema;
  if (schemaRaw && typeof schemaRaw === 'object' && !Array.isArray(schemaRaw)) {
    text = { format: { type: 'json_schema', schema: schemaRaw as Record<string, unknown> } };
  } else if (typeof mimeRaw === 'string') {
    if (mimeRaw === 'application/json') text = { format: { type: 'json_object' } };
    else if (mimeRaw !== 'text/plain') fail('response_mime_type', `Unsupported Gemini responseMimeType '${mimeRaw}'.`);
  }

  const thinkingRaw = gen.thinkingConfig ?? gen.thinking_config;
  const thinking = record(thinkingRaw);
  const reasoning: ReasoningParams = {};
  const budget = typeof thinking.thinkingBudget === 'number' && Number.isFinite(thinking.thinkingBudget)
    ? thinking.thinkingBudget
    : typeof thinking.thinking_budget === 'number' && Number.isFinite(thinking.thinking_budget)
      ? thinking.thinking_budget
      : undefined;
  if (budget !== undefined) {
    // -1 is Gemini's dynamic-thinking sentinel; the canonical budget has no faithful
    // representation for it, so refuse rather than silently drop (prompt integrity).
    if (budget < 0) fail('thinking_budget', `Gemini thinkingBudget ${budget} (dynamic thinking) has no faithful canonical representation.`);
    reasoning.budgetTokens = Math.floor(budget);
  }
  const levelRaw = thinking.thinkingLevel ?? thinking.thinking_level;
  if (typeof levelRaw === 'string') {
    const lower = levelRaw.toLowerCase();
    if (lower !== 'thinking_level_unspecified') {
      if ((EFFORT_LADDER as readonly string[]).includes(lower)) reasoning.effort = lower as ReasoningEffort;
      else fail('thinking_level', `Unsupported Gemini thinkingLevel '${levelRaw}'.`);
    }
  }

  if (body.cachedContent !== undefined || body.cached_content !== undefined) {
    fail('cached_content', 'Gemini cachedContent context caching has no canonical equivalent.');
  }

  const nRaw = gen.candidateCount ?? gen.candidate_count;
  const n = typeof nRaw === 'number' && Number.isInteger(nRaw) && nRaw >= 1 ? nRaw : undefined;

  return {
    model,
    stream,
    input,
    ...(instructions ? { instructions } : {}),
    ...(tools ? { tools } : {}),
    ...(toolChoice ? { toolChoice } : {}),
    ...(Object.keys(generation).length > 0 ? { generation } : {}),
    ...(text ? { text } : {}),
    ...(Object.keys(reasoning).length > 0 ? { reasoning } : {}),
    ...(n !== undefined ? { n } : {}),
  };
}

export function googleUsageToWire(usage: Usage | undefined): Wire | undefined {
  if (!usage) return undefined;
  const out: Wire = {
    promptTokenCount: usage.inputTokens,
    candidatesTokenCount: usage.outputTokens,
    totalTokenCount: usage.totalTokens ?? usage.inputTokens + usage.outputTokens,
  };
  if (usage.cachedInputTokens !== undefined) out.cachedContentTokenCount = usage.cachedInputTokens;
  if (usage.reasoningTokens !== undefined) out.thoughtsTokenCount = usage.reasoningTokens;
  if (usage.audioInputTokens !== undefined) {
    out.promptTokensDetails = [{ modality: 'AUDIO', tokenCount: usage.audioInputTokens }];
  }
  if (usage.audioOutputTokens !== undefined) {
    out.candidatesTokensDetails = [{ modality: 'AUDIO', tokenCount: usage.audioOutputTokens }];
  }
  return out;
}

function geminiFinishReasonOf(reason: string | undefined, status: CanonicalResponse['status']): string {
  if (reason === 'length') return 'MAX_TOKENS';
  if (reason === 'content_filter') return 'SAFETY';
  if (status === 'failed') return 'OTHER';
  return 'STOP';
}

function geminiOutputItemToWire(item: OutputItem): { parts: Wire[]; metadata: Wire; sawToolCall: boolean } {
  if (item.type === 'message') {
    return { parts: item.content.map((part) => partToWire(part)), metadata: {}, sawToolCall: false };
  }
  if (item.type === 'reasoning') {
    if (item.encrypted) fail('reasoning_signature', 'Gemini reasoning cannot carry encrypted OpenAI/Anthropic thought blobs.');
    if (hasForeignSignature(item, PROTOCOL)) fail('reasoning_signature', foreignSignatureMessage(item, PROTOCOL));
    const parts: Wire[] = [];
    if (item.text !== undefined || item.signature) {
      parts.push({
        text: item.text ?? '',
        thought: true,
        ...(item.signature ? { thoughtSignature: item.signature } : {}),
      });
    }
    return { parts, metadata: {}, sawToolCall: false };
  }
  if (item.type === 'tool_call') {
    if (hasForeignSignature(item, PROTOCOL)) fail('tool_call_signature', foreignSignatureMessage(item, PROTOCOL));
    return {
      parts: [{
        functionCall: { name: item.name, args: parseToolArguments(item.arguments) },
        ...(item.signature ? { thoughtSignature: item.signature } : {}),
      }],
      metadata: {},
      sawToolCall: true,
    };
  }
  if (item.type === 'extension') {
    if (item.protocol !== PROTOCOL) fail('output_item', `Cannot convert ${item.protocol} extension output to Gemini.`);
    const payload = record(item.payload);
    if (payload.type === 'candidate_metadata') {
      const metadata: Wire = {};
      if (payload.groundingMetadata !== undefined) metadata.groundingMetadata = payload.groundingMetadata;
      if (payload.logprobsResult !== undefined) metadata.logprobsResult = payload.logprobsResult;
      return { parts: [], metadata, sawToolCall: false };
    }
    fail('output_item', 'Gemini cannot place this extension item on the response wire.');
  }
  if (item.type === 'compaction') {
    fail('output_item', 'Responses context compaction items cannot be represented on Gemini.');
  }
  fail('output_item', `Gemini cannot render ${String((item as { type?: unknown }).type)} output items.`);
}

/** Canonical IR → Gemini generateContent response. */
export function canonicalToGoogleResponseObject(response: CanonicalResponse, model?: string): Wire {
  assertCanonicalResponseSupported(response, PROTOCOL);
  const sourceCandidates: CanonicalCandidate[] = response.candidates?.length
    ? response.candidates
    : [{ index: 0, status: response.status, ...(response.reason ? { reason: response.reason } : {}), output: response.output }];
  const candidates: Wire[] = [];
  for (const candidate of sourceCandidates) {
    const parts: Wire[] = [];
    let metadata: Wire = {};
    let sawToolCall = false;
    for (const item of candidate.output) {
      const converted = geminiOutputItemToWire(item);
      if (converted.parts.length) parts.push(...converted.parts);
      if (Object.keys(converted.metadata).length) metadata = { ...metadata, ...converted.metadata };
      if (converted.sawToolCall) sawToolCall = true;
    }
    const finishReasonRaw = candidate.reason ?? response.reason ?? (sawToolCall ? 'tool_calls' : undefined);
    candidates.push({
      index: candidate.index,
      content: { role: 'model', parts },
      ...metadata,
      finishReason: geminiFinishReasonOf(finishReasonRaw, candidate.status),
    });
  }
  const usage = googleUsageToWire(response.usage);
  const blockReason = record(response.vendor?.google).blockReason;
  const body: Wire = {
    ...(model ? { modelVersion: model } : {}),
    ...(response.id ? { responseId: response.id } : {}),
    ...(usage ? { usageMetadata: usage } : {}),
  };
  if (typeof blockReason === 'string' && candidates.every((candidate) => (candidate.content as Wire).parts.length === 0)) {
    body.promptFeedback = { blockReason };
  } else {
    body.candidates = candidates;
  }
  return body;
}

function geminiChunk(candidateIndex: number, parts: Wire[], model?: string, extra: Wire = {}): Wire {
  return {
    ...(model ? { modelVersion: model } : {}),
    candidates: [{
      index: candidateIndex,
      content: { role: 'model', parts },
      ...extra,
    }],
  };
}

/** Gemini streamGenerateContent SSE chunk encoder over canonical IR events. */
export class GoogleGeminiEventEncoder {
  private model = '';
  private terminal = false;
  private readonly emittedPartKeys = new Set<string>();
  private readonly emittedSignatureKeys = new Set<string>();
  private readonly emittedItemKeys = new Set<string>();

  public encode(event: StreamEvent, model: string, finalResponse?: CanonicalResponse): Wire[] {
    if (this.terminal) return [];
    assertCanonicalStreamEventSupported(event, PROTOCOL);
    if (model) this.model = model;
    const candidateIndex = event.candidateIndex ?? 0;
    if (event.type === 'response.created') {
      if (event.model) this.model = event.model;
      return [];
    }
    if (event.type === 'response.usage') return [];
    if (event.type === 'response.completed' || event.type === 'response.incomplete' || event.type === 'response.failed') {
      if (this.terminal) return [];
      this.terminal = true;
      if (!finalResponse) return [];
      return this.terminalChunk(finalResponse, model);
    }
    if (event.type === 'error') {
      if (this.terminal) return [];
      this.terminal = true;
      return [{ error: { code: 500, message: event.message, status: 'INTERNAL' } }];
    }
    if (event.type === 'response.output_text.delta') {
      if (!event.text) return [];
      return [geminiChunk(candidateIndex, [{ text: event.text }], this.model)];
    }
    if (event.type === 'response.reasoning.delta') {
      if (!event.text) return [];
      return [geminiChunk(candidateIndex, [{ text: event.text, thought: true }], this.model)];
    }
    if (event.type === 'response.output_text.annotation.added') return [];
    if (event.type === 'response.output_item.added') return [];
    if (event.type === 'response.content_part.added') {
      if (event.part.type === 'text') return [];
      const key = `${candidateIndex}:${event.index}:${event.partIndex}`;
      this.emittedPartKeys.add(key);
      this.emittedSignatureKeys.add(key);
      return [geminiChunk(candidateIndex, [partToWire(event.part)], this.model)];
    }
    if (event.type === 'response.content_part.done') {
      const key = `${candidateIndex}:${event.index}:${event.partIndex}`;
      if (event.part.type === 'text' && 'signature' in event.part && event.part.signature
        && !this.emittedSignatureKeys.has(key)) {
        this.emittedSignatureKeys.add(key);
        return [geminiChunk(candidateIndex, [{ text: '', thoughtSignature: event.part.signature }], this.model)];
      }
      this.emittedSignatureKeys.add(key);
      return [];
    }
    if (event.type === 'response.function_call.arguments.delta' || event.type === 'response.function_call.arguments.done') {
      return [];
    }
    if (event.type === 'response.output_item.done') {
      return this.encodeItemDone(candidateIndex, event.index, event.item);
    }
    return [];
  }

  public encodeTerminal(response: CanonicalResponse, model: string): Wire[] {
    if (this.terminal) return [];
    this.terminal = true;
    return this.terminalChunk(response, model);
  }

  private terminalChunk(response: CanonicalResponse, model: string): Wire[] {
    const sourceCandidates: CanonicalCandidate[] = response.candidates?.length
      ? response.candidates
      : [{ index: 0, status: response.status, ...(response.reason ? { reason: response.reason } : {}), output: response.output }];
    const candidates = sourceCandidates.map((candidate) => {
      const hasTool = candidate.output.some((item) => item.type === 'tool_call');
      const reason = candidate.reason ?? response.reason ?? (hasTool ? 'tool_calls' : undefined);
      return {
        index: candidate.index,
        content: { role: 'model', parts: [] as Wire[] },
        finishReason: geminiFinishReasonOf(reason, candidate.status),
      };
    });
    const usage = googleUsageToWire(response.usage);
    const blockReason = record(response.vendor?.google).blockReason;
    const modelVersion = this.model || model;
    if (typeof blockReason === 'string') {
      return [{
        ...(modelVersion ? { modelVersion } : {}),
        ...(usage ? { usageMetadata: usage } : {}),
        promptFeedback: { blockReason },
      }];
    }
    return [{
      ...(modelVersion ? { modelVersion } : {}),
      ...(response.id ? { responseId: response.id } : {}),
      candidates,
      ...(usage ? { usageMetadata: usage } : {}),
    }];
  }

  private encodeItemDone(candidateIndex: number, index: number, item: OutputItem): Wire[] {
    const itemKey = `${candidateIndex}:${index}`;
    if (item.type === 'message') {
      const parts: Wire[] = [];
      for (let partIndex = 0; partIndex < item.content.length; partIndex++) {
        const part = item.content[partIndex]!;
        const partKey = `${candidateIndex}:${index}:${partIndex}`;
        if (part.type === 'text') {
          if ('signature' in part && part.signature && !this.emittedSignatureKeys.has(partKey)) {
            this.emittedSignatureKeys.add(partKey);
            parts.push({ text: '', thoughtSignature: part.signature });
          }
          continue;
        }
        if (!this.emittedPartKeys.has(partKey)) {
          this.emittedPartKeys.add(partKey);
          parts.push(partToWire(part));
        }
      }
      return parts.length ? [geminiChunk(candidateIndex, parts, this.model)] : [];
    }
    if (this.emittedItemKeys.has(itemKey)) return [];
    this.emittedItemKeys.add(itemKey);
    if (item.type === 'reasoning') {
      if (hasForeignSignature(item, PROTOCOL)) fail('reasoning_signature', foreignSignatureMessage(item, PROTOCOL));
      return item.signature
        ? [geminiChunk(candidateIndex, [{ text: '', thought: true, thoughtSignature: item.signature }], this.model)]
        : [];
    }
    if (item.type === 'tool_call') {
      if (hasForeignSignature(item, PROTOCOL)) fail('tool_call_signature', foreignSignatureMessage(item, PROTOCOL));
      return [geminiChunk(candidateIndex, [{
        functionCall: { name: item.name, args: parseToolArguments(item.arguments) },
        ...(item.signature ? { thoughtSignature: item.signature } : {}),
      }], this.model)];
    }
    if (item.type === 'extension') {
      if (item.protocol !== PROTOCOL) fail('output_item', `Cannot convert ${item.protocol} extension output to Gemini.`);
      const payload = record(item.payload);
      if (payload.type !== 'candidate_metadata') {
        fail('output_item', 'Gemini cannot place this extension item on the response wire.');
      }
      const extra: Wire = {};
      if (payload.groundingMetadata !== undefined) extra.groundingMetadata = payload.groundingMetadata;
      if (payload.logprobsResult !== undefined) extra.logprobsResult = payload.logprobsResult;
      return [geminiChunk(candidateIndex, [], this.model, extra)];
    }
    fail('output_item', 'Gemini stream cannot render this output item.');
  }
}
