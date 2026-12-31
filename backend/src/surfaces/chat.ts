import type { ChatCompletionRequest } from '../types/openai.js';
import type { ExecutionResult } from '../types/router.js';
import { normalizeLegacyChatRequest } from '../protocols/chat-compat.js';
import { chatRequestToIR, irToChatResponse } from '../ir/adapters/openai-chat.js';
import { canonicalResponseToEvents } from '../ir/stream.js';
import { ChatEventEncoder } from '../ir/adapters/openai-chat-stream.js';
import { IrUnsupportedError } from '../ir/errors.js';
import { createReasoningSummaryFoldState, foldReasoningSummaryEvent, foldReasoningSummaryResponse, stripSignedEventForChat, stripSignedResponseForChat, type ReasoningSummaryFoldState } from '../ir/portable-chat-compat.js';
import { buildChatOcrSummaryFrame } from './ocr-headers.js';
import type { ChatSurface, SurfaceParseResult } from './types.js';

interface ChatSurfaceState {
  encoder: ChatEventEncoder;
  summaryFold: ReasoningSummaryFoldState;
}

/** OpenAI Chat Completions is a protocol boundary, never the execution IR. */
export const chatSurface: ChatSurface = {
  wire: 'openai-chat',
  exec: 'chat-pipeline',
  capture: true,
  routePath: '/v1/chat/completions',
  detectSuffix: '/v1/chat/completions',

  parse(body: unknown): SurfaceParseResult {
    const messages = (body as { messages?: unknown } | null | undefined)?.messages;
    if (!body || !Array.isArray(messages)) {
      return { error: 'Invalid request: "messages" array is required.' };
    }
    try {
      const wire = normalizeLegacyChatRequest(body as ChatCompletionRequest);
      return { request: chatRequestToIR(wire), state: { encoder: new ChatEventEncoder({ deferUsage: true }), summaryFold: createReasoningSummaryFoldState() } };
    } catch (err) {
      return {
        error: (err as Error | undefined)?.message || 'Invalid request.',
        ...(err instanceof IrUnsupportedError ? { errorCode: 'unsupported_parameter' } : {}),
      };
    }
  },

  encodeJson(result: ExecutionResult): unknown {
    // Output-direction chat boundary: opaque signed/encrypted reasoning and
    // signed tool calls are stripped here (never on the canonical response —
    // capture/history keep the signatures). The count rides the trace and the
    // X-OCR-Stripped-Signatures header, stamped by the orchestrator.
    // The reasoning summary is folded into the reasoning text FIRST (portable
    // projection): chat has no summary slot, and the summary is prompt-bearing.
    const folded = foldReasoningSummaryResponse(result.response!).response;
    const response = stripSignedResponseForChat(folded).response;
    return irToChatResponse(response, response.id ?? `chatcmpl-${Date.now()}`, result.modelUsed);
  },

  encodeStream(result: ExecutionResult): string[] {
    const state: ChatSurfaceState = { encoder: new ChatEventEncoder({ deferUsage: true }), summaryFold: createReasoningSummaryFoldState() };
    const frames: string[] = [];
    // Mirror encodeJson / anthropicSurface / geminiSurface: fold reasoning
    // summaries and strip signed items BEFORE expanding canonical events so
    // buffered SSE keeps the exact `[text, ...summary].join('\n')` order.
    const folded = foldReasoningSummaryResponse(result.response!).response;
    const response = stripSignedResponseForChat(folded).response;
    for (const event of canonicalResponseToEvents(response)) {
      const frame = chatSurface.encodeChunk!(event, {
        model: result.modelUsed,
        includeUsage: true,
        state,
      });
      if (frame !== null) frames.push(frame);
    }
    frames.push(...chatSurface.streamEnd!(result, state, {
      model: result.modelUsed, includeUsage: true, state,
    }));
    return frames;
  },

  streamEnd(result: ExecutionResult, state: unknown): string[] {
    const encoder = (state as ChatSurfaceState).encoder;
    // The terminal frames encode from the STRIPPED copy (see encodeJson): a
    // signed/encrypted reasoning item or signed tool call must not kill a turn
    // whose bytes are already committed; the count is visible on the trace and
    // the summary frame, and the canonical response keeps its signatures.
    // Reasoning summaries are folded first, same as `encodeJson`.
    const response = stripSignedResponseForChat(
      foldReasoningSummaryResponse(result.response!).response,
    ).response;
    if (response.status === 'failed') {
      const errorFrame = encoder.encode(
        {
          type: 'response.failed',
          ...(response.reason ? { reason: response.reason } : {}),
          ...(response.error ? { error: response.error } : {}),
        },
        result.modelUsed,
      );
      return errorFrame
        ? [`data: ${JSON.stringify(errorFrame)}\n\n`, buildChatOcrSummaryFrame(result)]
        : [buildChatOcrSummaryFrame(result)];
    }
    if (encoder.isTerminated) {
      // An in-band error event already closed the stream: do not append [DONE].
      return [buildChatOcrSummaryFrame(result)];
    }
    return [
      ...encoder.finish(response, result.modelUsed).map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`),
      buildChatOcrSummaryFrame(result),
      'data: [DONE]\n\n',
    ];
  },

  encodeChunk(event, ctx) {
    if (event.type === 'response.usage' && !ctx.includeUsage) return null;
    const state = ctx.state as ChatSurfaceState | undefined;
    const encoder = state?.encoder ?? new ChatEventEncoder();
    const folded = foldReasoningSummaryEvent(event, state?.summaryFold);
    if (folded === null) return null;
    const safe = stripSignedEventForChat(folded);
    if (safe === null) return null;
    const chunk = encoder.encode(safe, ctx.model);
    return chunk ? `data: ${JSON.stringify(chunk)}\n\n` : null;
  },

  /**
   * The output-direction portable projection (ADR-0033 amendment) runs in
   * `encodeChunk`/`streamEnd` BEFORE the encoder: a reasoning summary is folded
   * into the reasoning text (the only slot chat renders) and signed reasoning /
   * signed tool calls are stripped, so neither reaches this path. The chat
   * encoder still validates every canonical stream event up front
   * (`assertCanonicalStreamEventSupported`) and throws `IrUnsupportedError`
   * mid-turn for anything chat cannot represent — extra candidates, extension
   * items, unrecognized controls. That is NOT one code: gating on a single code
   * leaves the same silent close (no `[DONE]`, no reason) for its siblings.
   * Answer in-band for every chat-side rejection; anything else keeps the bare
   * close.
   */
  resetStreamState(state: unknown): void {
    const s = state as ChatSurfaceState | undefined;
    if (!s) return;
    s.encoder = new ChatEventEncoder({ deferUsage: true });
    s.summaryFold = createReasoningSummaryFoldState();
  },

  streamError(err): string | null {
    if (!(err instanceof IrUnsupportedError) || err.protocol !== 'openai-chat') return null;
    return `data: ${JSON.stringify(chatErrorBody(err.statusCode, err.message, 'unsupported_parameter'))}\n\n`;
  },

  errorBody(status: number, message: string, code?: string): unknown {
    return chatErrorBody(status, message, code);
  },

  executionError(err: unknown): { status: number; body: unknown } {
    const e = err as { statusCode?: unknown; message?: string; code?: string; name?: string } | null | undefined;
    const statusCode = e?.statusCode;
    const status =
      typeof statusCode === 'number' && Number.isInteger(statusCode) && statusCode >= 400 && statusCode < 600
        ? statusCode
        : 500;
    const code = e?.name === 'IrUnsupportedError' ? 'unsupported_parameter' : e?.code;
    return { status, body: chatErrorBody(status, e?.message || 'Internal Router Error', code) };
  },
};

function chatErrorBody(status: number, message: string, code?: string): unknown {
  const error: Record<string, string> = {
    message,
    type: status >= 500 ? 'api_error' : 'invalid_request_error',
  };
  if (code !== undefined) error.code = code;
  return { error };
}
