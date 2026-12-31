import type { LLMProvider, UpstreamEventContext, CallCredential } from '../base.js';
import type { ModelRegistration, ProviderConfig } from '../../config/types.js';
import type { CanonicalRequest, CanonicalResponse, StreamEvent } from '../../ir/types.js';
import { canonicalToResponsesPayload, responsesResponseToIR, responsesUsageFromWire } from '../../ir/adapters/openai-responses.js';
import { degradePortableChatRequest } from '../../ir/portable-chat-compat.js';
import { OpenAIResponsesStreamDecoder } from '../../ir/adapters/openai-responses-stream.js';
import { UpstreamError } from '../../resilience/error-classifier.js';
import {
  DEFAULT_PROVIDER_TIMEOUT_MS,
  DEFAULT_STREAM_IDLE_TIMEOUT_MS,
  DEFAULT_STREAM_TIMEOUT_MS,
} from '../../config/defaults.js';
import { postProviderJson, setDefaultHeaderCaseInsensitive, setHeaderCaseInsensitive } from './http-json.js';
import { postProviderStream } from './http-stream.js';
import { isCompactionTrigger } from '../../session/resp-store.js';
import { DIAGNOSTIC_ERROR_BODY_MAX_CHARS, redactUpstreamBody } from '../../observability/upstream-body-redaction.js';

function parseCompletion(
  data: { status?: string; error?: { message?: string } },
  provider: string,
  modelId: string,
  headers: Record<string, string>,
): CanonicalResponse {
  if (data.status === 'failed') {
    const redact = { headers, maxChars: DIAGNOSTIC_ERROR_BODY_MAX_CHARS };
    const safeMessage = redactUpstreamBody(
      data.error?.message || 'Upstream Responses turn failed.',
      redact,
    );
    const safeBody = redactUpstreamBody(JSON.stringify(data.error ?? {}), redact);
    throw new UpstreamError({
      message: safeMessage,
      status: 502,
      errorBody: safeBody,
      provider,
      modelId,
    });
  }
  return responsesResponseToIR(data);
}

/** OpenAI Responses upstream. The provider speaks Canonical IR only. */
export class OpenAIResponsesProvider implements LLMProvider {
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
    return headers;
  }

  public async createCompletion(
    request: CanonicalRequest,
    model: ModelRegistration,
    upstreamEventContext?: UpstreamEventContext,
    credential?: CallCredential,
    _sessionId?: string,
    signal?: AbortSignal,
  ): Promise<CanonicalResponse> {
    const headers = this.headers(credential);
    const compat = model.compatibility ?? this.config.compatibility;
    const payloadRequest = degradePortableChatRequest(request, 'openai-responses').request;
    const encoded = canonicalToResponsesPayload(payloadRequest, model, false, compat);
    const compact = request.responsesCompact;
    const data = await postProviderJson({
      url: `${this.config.baseUrl.replace(/\/+$/, '')}/responses${compact ? '/compact' : ''}`,
      headers,
      payload: compact ? { ...compact, model: model.upstreamModel, input: encoded.input } : encoded,
      model,
      provider: this.name,
      label: 'responses',
      timeoutMs: this.config.timeoutMs || DEFAULT_PROVIDER_TIMEOUT_MS,
      upstreamEventContext,
      signal,
    }) as { status?: string; error?: { message?: string } };
    if (compact) {
      const response = data as Record<string, unknown>;
      if (!response || response.object !== 'response.compaction' || !Array.isArray(response.output) ||
        !response.output.some(item => item?.type === 'compaction' && typeof item.encrypted_content === 'string')) {
        throw new UpstreamError({
          message: 'Upstream did not return a valid compacted Responses window.',
          status: 502, provider: this.name, modelId: model.id,
        });
      }
      return {
        status: 'completed', output: [],
        usage: responsesUsageFromWire(response.usage),
        vendor: { 'openai-responses': { compactedResponse: response } },
      };
    }
    const response = parseCompletion(data, this.name, model.id, headers);
    if (request.input.some(isCompactionTrigger) &&
      (response.output.length !== 1 || response.output[0]?.type !== 'compaction' ||
        typeof response.output[0].encrypted_content !== 'string')) {
      throw new UpstreamError({
        message: 'An explicit compaction trigger requires exactly one encrypted compaction output item.',
        status: 502, provider: this.name, modelId: model.id,
      });
    }
    return response;
  }

  public async createStream(
    request: CanonicalRequest,
    model: ModelRegistration,
    upstreamEventContext?: UpstreamEventContext,
    credential?: CallCredential,
    _sessionId?: string,
    signal?: AbortSignal,
  ): Promise<AsyncIterable<StreamEvent>> {
    const headers = this.headers(credential);
    const compat = model.compatibility ?? this.config.compatibility;
    const payloadRequest = degradePortableChatRequest(request, 'openai-responses').request;
    return postProviderStream({
      url: `${this.config.baseUrl.replace(/\/+$/, '')}/responses`,
      headers,
      payload: canonicalToResponsesPayload(payloadRequest, model, true, compat),
      model,
      provider: this.name,
      label: 'responses',
      timeoutMs: this.config.streamTimeoutMs || DEFAULT_STREAM_TIMEOUT_MS,
      idleTimeoutMs: this.config.streamIdleTimeoutMs || DEFAULT_STREAM_IDLE_TIMEOUT_MS,
      ttftTimeoutMs: this.config.ttftTimeoutMs,
      upstreamEventContext,
      signal,
      createDecoder: () => new OpenAIResponsesStreamDecoder(),
      parseBuffered: (body) =>
        parseCompletion(body as { status?: string; error?: { message?: string } }, this.name, model.id, headers),
    });
  }
}
