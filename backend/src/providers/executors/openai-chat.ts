import { LLMProvider, type UpstreamEventContext, type CallCredential } from '../base.js';
import type { ModelRegistration, ProviderConfig } from '../../config/types.js';
import type { ChatCompletionChunk, ChatCompletionResponse } from '../../types/openai.js';
import type { CanonicalRequest, CanonicalResponse, StreamEvent } from '../../ir/types.js';
import { chatResponseToIR, irToChatRequest, applyReasoningField } from '../../ir/adapters/openai-chat.js';
import { degradePortableChatRequest } from '../../ir/portable-chat-compat.js';
import { ChatStreamDecoder } from '../../ir/adapters/openai-chat-stream.js';
import { postProviderJson, setDefaultHeaderCaseInsensitive, setHeaderCaseInsensitive } from './http-json.js';
import { postProviderStream } from './http-stream.js';
import {
  DEFAULT_PROVIDER_TIMEOUT_MS,
  DEFAULT_STREAM_IDLE_TIMEOUT_MS,
  DEFAULT_STREAM_TIMEOUT_MS,
} from '../../config/defaults.js';

/** OpenAI's newer series (o1/o3/o4/gpt-5) rejects `max_tokens`; an explicit
 *  per-model override wins, otherwise the family is sniffed from the upstream id.
 *  Shared with the connectivity probe so a probe cannot fail on a parameter the
 *  gateway itself would have sent correctly. */
export const usesMaxCompletionTokensParam = (upstreamModel: string, explicit?: boolean): boolean =>
  explicit ?? /(?:^|\/)(?:o1|o3|o4|gpt-5)(?:$|[-_.:])/i.test(upstreamModel);

export class OpenAIChatProvider implements LLMProvider {
  public name: string;
  private config: ProviderConfig;

  constructor(config: ProviderConfig) {
    this.name = config.name;
    this.config = config;
  }

  dialBaseFor(): string {
    return this.config.baseUrl;
  }

  private headers(credential?: CallCredential): Record<string, string> {
    const headers: Record<string, string> = {
      ...this.config.headers,
    };
    setDefaultHeaderCaseInsensitive(headers, 'Content-Type', 'application/json');
    const apiKey = credential?.key ?? this.config.apiKey;
    if (apiKey) setHeaderCaseInsensitive(headers, 'Authorization', `Bearer ${apiKey}`);
    if (this.config.organization) setHeaderCaseInsensitive(headers, 'OpenAI-Organization', this.config.organization);
    return headers;
  }

  /** One explicit, adapter-owned whitelist feeds both buffered and streaming calls. */
  private payload(request: CanonicalRequest, model: ModelRegistration, stream: boolean): Record<string, unknown> {
    const compat = model.compatibility ?? this.config.compatibility;
    const chat = irToChatRequest(degradePortableChatRequest(request, 'openai-chat').request, model.upstreamModel, {
      carrierExtensions: false,
      compatibility: compat,
      model,
    });
    if (model.temperature === false) delete chat.temperature;
    if (!stream) delete chat.stream_options;
    const useMaxCompletionTokens = usesMaxCompletionTokensParam(model.upstreamModel, model.usesMaxCompletionTokens);
    const out: Record<string, unknown> = {
      ...chat,
      model: model.upstreamModel,
      stream,
      ...(stream && model.supportsStreamOptions !== false ? { stream_options: { include_usage: true } } : {}),
    };
    // A declared `reasoningField` turns the level into the host's OWN spelling
    // (DeepSeek `thinking.type`, Qwen `enable_thinking`, …). `suppressReasoningEffort`
    // already dropped `reasoning_effort` in the adapter; nothing to add here.
    if (compat?.reasoningField && request.reasoning?.effort) {
      applyReasoningField(out, compat.reasoningField, request.reasoning.effort);
    }
    // Per-model extra body fields (def `body`) merge LAST, so an operator can
    // override anything the wire produced for a quirky host.
    const extraBody = model.body ?? this.config.body;
    if (extraBody) Object.assign(out, extraBody);
    // The model's declared output cap also bounds operator `body` overrides,
    // so an extra body cannot re-open the 400 the candidate clamp closed.
    const maxOutputTokens = model.maxOutputTokens;
    if (typeof maxOutputTokens === 'number' && Number.isFinite(maxOutputTokens) && maxOutputTokens > 0) {
      for (const key of ['max_tokens', 'max_completion_tokens'] as const) {
        const value = out[key];
        if (typeof value === 'number' && value > maxOutputTokens) out[key] = maxOutputTokens;
      }
    }
    if (useMaxCompletionTokens && out.max_tokens !== undefined) {
      out.max_completion_tokens = out.max_tokens;
      delete out.max_tokens;
    }
    return out;
  }

  public async createCompletion(
    request: CanonicalRequest,
    model: ModelRegistration,
    upstreamEventContext?: UpstreamEventContext,
    credential?: CallCredential,
    _sessionId?: string,
    signal?: AbortSignal,
  ): Promise<CanonicalResponse> {
    const payload = this.payload(request, model, false);
    const data = await postProviderJson({
      url: `${this.config.baseUrl.replace(/\/+$/, '')}/chat/completions`,
      headers: this.headers(credential),
      payload,
      model,
      provider: this.name,
      label: 'chat',
      timeoutMs: this.config.timeoutMs || DEFAULT_PROVIDER_TIMEOUT_MS,
      upstreamEventContext,
      signal,
    });
    return chatResponseToIR(data as ChatCompletionResponse);
  }

  public async createStream(
    request: CanonicalRequest,
    model: ModelRegistration,
    upstreamEventContext?: UpstreamEventContext,
    credential?: CallCredential,
    _sessionId?: string,
    signal?: AbortSignal,
  ): Promise<AsyncIterable<StreamEvent>> {
    return postProviderStream({
      url: `${this.config.baseUrl.replace(/\/+$/, '')}/chat/completions`,
      headers: this.headers(credential),
      payload: this.payload(request, model, true),
      model,
      provider: this.name,
      label: 'chat',
      timeoutMs: this.config.streamTimeoutMs || DEFAULT_STREAM_TIMEOUT_MS,
      idleTimeoutMs: this.config.streamIdleTimeoutMs || DEFAULT_STREAM_IDLE_TIMEOUT_MS,
      ttftTimeoutMs: this.config.ttftTimeoutMs,
      upstreamEventContext,
      signal,
      createDecoder: () => {
        const decoder = new ChatStreamDecoder();
        let terminated = false;
        return {
          get terminated() { return terminated; },
          push(payload) {
            const chunk = payload as ChatCompletionChunk;
            const events = decoder.push(chunk);
            if (chunk.choices?.some((choice) => choice.finish_reason) || events.some((e) => e.type === 'error')) {
              terminated = true;
            }
            return events;
          },
          finish: () => decoder.finish(),
        };
      },
      parseBuffered: (body) => chatResponseToIR(body as ChatCompletionResponse),
    });
  }
}
