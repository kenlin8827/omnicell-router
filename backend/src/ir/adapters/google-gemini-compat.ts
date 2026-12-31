import crypto from 'node:crypto';
import { EFFORT_LADDER, type ReasoningEffort } from '../../types/router.js';
import { canonicalToolArgs } from '../tool-identity.js';
import { canonicalJsonSchema } from '../schema-dialect.js';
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
import { fail, geminiMediaPartFromWire, partToWire, record } from './google-gemini.js';
import {
  normalizeToolArgumentsToString,
  toolCallArgumentsForResponseObject,
} from './tool-arguments.js';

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
        const argumentsJson = normalizeToolArgumentsToString(call.args);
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
        const toolContent: ContentPart[] = [];
        const rawResponseParts = Array.isArray(response.parts) ? response.parts : [];
        if (result.text.length > 0 || rawResponseParts.length === 0) {
          toolContent.push({ type: 'text', text: result.text });
        }
        for (const rawResponsePart of rawResponseParts) {
          const media = geminiMediaPartFromWire(rawResponsePart);
          if (media) {
            toolContent.push(media);
            continue;
          }
          const partObj = record(rawResponsePart);
          if (typeof partObj.text === 'string') {
            toolContent.push({ type: 'text', text: partObj.text });
            continue;
          }
          toolContent.push({ type: 'extension', protocol: PROTOCOL, payload: rawResponsePart });
        }
        input.push({
          type: 'tool_result',
          callId,
          content: toolContent,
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
      const media = geminiMediaPartFromWire(rawPart);
      if (media) {
        appendPart(role === 'assistant' ? 'assistant' : 'user', media);
        continue;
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
            ? canonicalJsonSchema(parametersRaw) as Record<string, unknown>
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
    text = { format: { type: 'json_schema', schema: canonicalJsonSchema(schemaRaw) as Record<string, unknown> } };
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

  const rawModalities = gen.responseModalities ?? gen.response_modalities;
  let outputModalities: CanonicalRequest['outputModalities'];
  if (rawModalities !== undefined) {
    if (!Array.isArray(rawModalities)) {
      fail('output_modality', 'Gemini responseModalities must be an array.');
    }
    const parsed: Array<'text' | 'image' | 'audio'> = [];
    for (const m of rawModalities) {
      if (typeof m !== 'string') {
        fail('output_modality', `Unsupported Gemini responseModality '${String(m)}'.`);
      }
      const lower = m.toLowerCase();
      if (lower === 'modality_unspecified') continue;
      if (lower === 'text' || lower === 'image' || lower === 'audio') parsed.push(lower);
      else fail('output_modality', `Unsupported Gemini responseModality '${m}'.`);
    }
    if (parsed.length > 0) outputModalities = parsed;
  }
  const responseLogprobs = gen.responseLogprobs !== undefined ? gen.responseLogprobs : gen.response_logprobs;
  let logprobs: boolean | undefined;
  if (responseLogprobs !== undefined) {
    if (typeof responseLogprobs !== 'boolean') {
      fail('logprobs', 'Gemini responseLogprobs must be a boolean.');
    }
    if (responseLogprobs === true) logprobs = true;
  }
  const topLogprobsRaw = gen.logprobs;
  let topLogprobs: number | undefined;
  if (topLogprobsRaw !== undefined) {
    if (typeof topLogprobsRaw !== 'number' || !Number.isInteger(topLogprobsRaw) || topLogprobsRaw < 0) {
      fail('logprobs', 'Gemini logprobs must be a non-negative integer.');
    }
    // Protobuf JSON defaults serialize `{ responseLogprobs: false, logprobs: 0 }`;
    // only treat logprobs as requested when explicitly enabled or > 0 (and not disabled).
    if (responseLogprobs === true || (responseLogprobs !== false && topLogprobsRaw > 0)) {
      topLogprobs = topLogprobsRaw;
    }
  }
  const speechConfig = gen.speechConfig ?? gen.speech_config;
  if (speechConfig !== undefined && (!speechConfig || typeof speechConfig !== 'object' || Array.isArray(speechConfig))) {
    fail('speech_config', 'Gemini speechConfig must be an object.');
  }
  const imageConfig = gen.imageConfig ?? gen.image_config;
  if (imageConfig !== undefined && (!imageConfig || typeof imageConfig !== 'object' || Array.isArray(imageConfig))) {
    fail('image_config', 'Gemini imageConfig must be an object.');
  }
  const safetySettings = body.safetySettings !== undefined ? body.safetySettings : body.safety_settings;
  if (safetySettings !== undefined && !Array.isArray(safetySettings)) {
    fail('safety_settings', 'Gemini safetySettings must be an array.');
  }
  const includeThoughts = thinking.includeThoughts !== undefined ? thinking.includeThoughts : thinking.include_thoughts;
  if (includeThoughts !== undefined && typeof includeThoughts !== 'boolean') {
    fail('include_thoughts', 'Gemini includeThoughts must be a boolean.');
  }
  let audioOutput: CanonicalRequest['audioOutput'];
  if (speechConfig && typeof speechConfig === 'object' && !Array.isArray(speechConfig)) {
    const voiceConfig = record(record(speechConfig).voiceConfig ?? record(speechConfig).voice_config);
    const prebuilt = record(voiceConfig.prebuiltVoiceConfig ?? voiceConfig.prebuilt_voice_config);
    const voiceName = typeof prebuilt.voiceName === 'string' ? prebuilt.voiceName
      : typeof prebuilt.voice_name === 'string' ? prebuilt.voice_name : undefined;
    if (voiceName) audioOutput = { voice: voiceName };
  }
  const hasSpeechConfig = speechConfig !== undefined && Object.keys(speechConfig as Record<string, unknown>).length > 0;
  const hasImageConfig = imageConfig !== undefined && Object.keys(imageConfig as Record<string, unknown>).length > 0;
  const googleVendor = {
    ...(hasSpeechConfig ? { speechConfig } : {}),
    ...(hasImageConfig ? { imageConfig } : {}),
    ...(safetySettings !== undefined ? { safetySettings } : {}),
    ...(includeThoughts !== undefined ? { includeThoughts } : {}),
  };

  return {
    model,
    stream,
    input,
    ...(instructions ? { instructions } : {}),
    ...(tools ? { tools } : {}),
    ...(toolChoice ? { toolChoice } : {}),
    ...(Object.keys(generation).length > 0 ? { generation } : {}),
    ...(text ? { text } : {}),
    ...(outputModalities ? { outputModalities } : {}),
    ...(audioOutput ? { audioOutput } : {}),
    ...(logprobs ? { logprobs } : {}),
    ...(topLogprobs !== undefined ? { topLogprobs } : {}),
    ...(Object.keys(reasoning).length > 0 ? { reasoning } : {}),
    ...(n !== undefined ? { n } : {}),
    ...(Object.keys(googleVendor).length ? { vendor: { [PROTOCOL]: googleVendor } } : {}),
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

/**
 * Google RPC `status` + HTTP code for a canonical upstream error code. A Gemini
 * client branches on the gRPC status (`RESOURCE_EXHAUSTED` is retried with
 * backoff, `UNAVAILABLE` fails over), so collapsing every mid-stream error into
 * `500 / INTERNAL` erases the one fact the client needs. Unknown and absent
 * codes still answer `500 / INTERNAL`.
 */
import { geminiWireErrorStatus as geminiErrorStatus } from '../stream-error-classification.js';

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
        functionCall: { name: item.name, args: toolCallArgumentsForResponseObject(item.arguments, PROTOCOL) },
        ...(item.signature ? { thoughtSignature: item.signature } : {}),
      }],
      metadata: {},
      sawToolCall: true,
    };
  }
  if (item.type === 'extension') {
    const payload = record(item.payload);
    if (item.protocol === 'openai-responses' && payload.type === 'image_generation_call') {
      if (typeof payload.result === 'string' && payload.result.length > 0) {
        return {
          parts: [{ inlineData: { mimeType: 'image/png', data: payload.result } }],
          metadata: {},
          sawToolCall: false,
        };
      }
      return { parts: [], metadata: {}, sawToolCall: false };
    }
    if (item.protocol !== PROTOCOL) fail('output_item', `Cannot convert ${item.protocol} extension output to Gemini.`);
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
      this.model = event.model ?? model ?? '';
      return [];
    }
    if (event.type === 'response.usage') return [];
    if (event.type === 'response.failed') {
      if (this.terminal) return [];
      this.terminal = true;
      const code = event.error?.code ?? finalResponse?.error?.code;
      const message = event.error?.message ?? finalResponse?.error?.message ?? event.reason ?? finalResponse?.reason ?? 'Upstream stream failed.';
      return [{ error: { ...geminiErrorStatus(code), message } }];
    }
    if (event.type === 'response.completed' || event.type === 'response.incomplete') {
      if (this.terminal) return [];
      this.terminal = true;
      if (!finalResponse) return [];
      return this.terminalChunk(finalResponse, model);
    }
    if (event.type === 'error') {
      if (this.terminal) return [];
      this.terminal = true;
      return [{ error: { ...geminiErrorStatus(event.code), message: event.message } }];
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
      if (event.part.type === 'audio' && event.part.source.kind === 'base64' && event.part.source.data.length === 0) {
        return [];
      }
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
      if (event.part.type === 'audio' && !this.emittedPartKeys.has(key)) {
        if (event.part.source.kind !== 'base64' || event.part.source.data.length > 0) {
          this.emittedPartKeys.add(key);
          this.emittedSignatureKeys.add(key);
          return [geminiChunk(candidateIndex, [partToWire(event.part)], this.model)];
        }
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
    if (response.status === 'failed') {
      return [{
        error: {
          ...geminiErrorStatus(response.error?.code),
          message: response.error?.message ?? response.reason ?? 'Upstream stream failed.',
        },
      }];
    }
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
    if (typeof blockReason === 'string' && sourceCandidates.every((candidate) => candidate.output.length === 0)) {
      return [{
        ...(modelVersion ? { modelVersion } : {}),
        ...(response.id ? { responseId: response.id } : {}),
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
          if (part.type === 'audio' && part.source.kind === 'base64' && part.source.data.length === 0) {
            continue;
          }
          this.emittedPartKeys.add(partKey);
          parts.push(partToWire(part));
        }
      }
      return parts.length ? [geminiChunk(candidateIndex, parts, this.model)] : [];
    }
    if (this.emittedItemKeys.has(itemKey)) return [];
    this.emittedItemKeys.add(itemKey);
    if (item.type === 'reasoning') {
      if (item.encrypted) fail('reasoning_signature', 'Gemini reasoning cannot carry encrypted OpenAI/Anthropic thought blobs.');
      if (hasForeignSignature(item, PROTOCOL)) fail('reasoning_signature', foreignSignatureMessage(item, PROTOCOL));
      return item.signature
        ? [geminiChunk(candidateIndex, [{ text: '', thought: true, thoughtSignature: item.signature }], this.model)]
        : [];
    }
    if (item.type === 'tool_call') {
      if (hasForeignSignature(item, PROTOCOL)) fail('tool_call_signature', foreignSignatureMessage(item, PROTOCOL));
      return [geminiChunk(candidateIndex, [{
        functionCall: { name: item.name, args: toolCallArgumentsForResponseObject(item.arguments, PROTOCOL) },
        ...(item.signature ? { thoughtSignature: item.signature } : {}),
      }], this.model)];
    }
    if (item.type === 'extension') {
      const payload = record(item.payload);
      if (item.protocol === 'openai-responses' && payload.type === 'image_generation_call') {
        if (typeof payload.result === 'string' && payload.result.length > 0) {
          return [geminiChunk(candidateIndex, [{ inlineData: { mimeType: 'image/png', data: payload.result } }], this.model)];
        }
        return [];
      }
      if (item.protocol !== PROTOCOL) fail('output_item', `Cannot convert ${item.protocol} extension output to Gemini.`);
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
