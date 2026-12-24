import type { ExecutionResult } from '../types/router.js';
import { googleRequestToIR } from '../ir/adapters/google-gemini-compat.js';
import {
  GoogleGeminiEventEncoder,
  canonicalToGoogleResponseObject,
} from '../ir/adapters/google-gemini-compat.js';
import { canonicalResponseToEvents } from '../ir/stream.js';
import { createReasoningSummaryFoldState, foldReasoningSummaryEvent, foldReasoningSummaryResponse, type ReasoningSummaryFoldState } from '../ir/portable-chat-compat.js';
import { stripForeignSignatureEvent, stripForeignSignatureResponse } from '../ir/signature-issuer.js';
import { IrUnsupportedError } from '../ir/errors.js';
import type { StreamEvent } from '../ir/types.js';
import { buildChatOcrSummaryFrame } from './ocr-headers.js';
import type { ChatSurface, ChatChunkContext, SurfaceParseResult, SurfacePathContext } from './types.js';

interface GeminiSurfaceState {
  encoder: GoogleGeminiEventEncoder;
  summaryFold: ReasoningSummaryFoldState;
}

const GEMINI_PATH = /\/v1beta\/models\/([^/:]+):([^/]+)$/i;
const GEMINI_INFER_PATH = /\/v1beta\/models\/[^/:]+:(?:generateContent|streamGenerateContent)$/i;

function sse(payload: unknown): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

function grpcStatus(status: number): string {
  switch (status) {
    case 400: return 'INVALID_ARGUMENT';
    case 401: return 'UNAUTHENTICATED';
    case 403: return 'PERMISSION_DENIED';
    case 404: return 'NOT_FOUND';
    case 408: return 'DEADLINE_EXCEEDED';
    case 409: return 'ABORTED';
    case 413: return 'INVALID_ARGUMENT';
    case 429: return 'RESOURCE_EXHAUSTED';
    case 499: return 'CANCELLED';
    case 500: return 'INTERNAL';
    case 501: return 'UNIMPLEMENTED';
    case 503: return 'UNAVAILABLE';
    case 504: return 'DEADLINE_EXCEEDED';
    default: return status >= 500 ? 'INTERNAL' : 'INVALID_ARGUMENT';
  }
}

function geminiErrorBody(status: number, message: string, code?: string): unknown {
  return {
    error: {
      code: status,
      message,
      status: grpcStatus(status),
      ...(code ? { details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: code }] } : {}),
    },
  };
}

function pathStreamQuery(query: string | undefined): boolean {
  if (!query) return false;
  return /(?:^|&)alt=sse(?:&|$)/i.test(query);
}

function decodeGeminiModelSegment(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

/** Google Gemini generateContent / streamGenerateContent inbound surface. */
export const geminiSurface: ChatSurface = {
  wire: 'google-gemini',
  exec: 'chat-pipeline',
  capture: true,
  routePath: '/v1beta/models/:modelaction',
  detectSuffix: ':modelaction',

  matchesPath(path: string): boolean {
    return path === '/v1beta/models/:modelaction' || GEMINI_INFER_PATH.test(path);
  },

  parse(body: unknown, pathCtx?: SurfacePathContext): SurfaceParseResult {
    let model: string | undefined;
    let action: string | undefined;
    const path = pathCtx?.path ?? '';
    const match = GEMINI_PATH.exec(path);
    if (match) {
      const decodedModel = decodeGeminiModelSegment(match[1]!);
      if (decodedModel === null) {
        return { error: 'Invalid percent-encoding in Gemini model path.' };
      }
      model = decodedModel;
      action = match[2];
    }
    const raw = body && typeof body === 'object' && !Array.isArray(body)
      ? body as Record<string, unknown>
      : {};
    try {
      if (action !== undefined) {
        const normalizedAction = action.toLowerCase();
        if (normalizedAction !== 'generatecontent' && normalizedAction !== 'streamgeneratecontent' && normalizedAction !== 'modelaction') {
          return { error: `Unsupported Gemini action '${action}'.`, errorCode: 'unsupported_parameter' };
        }
      }
      const actionLower = action?.toLowerCase();
      const stream = actionLower === 'streamgeneratecontent'
        || pathStreamQuery(pathCtx?.query)
        || raw.stream === true;
      const parsedModel = model?.trim()
        || (typeof raw.model === 'string' && raw.model.trim())
        || 'auto';
      const request = googleRequestToIR(body ?? {}, { model: parsedModel, stream });
      return { request, state: { encoder: new GoogleGeminiEventEncoder(), summaryFold: createReasoningSummaryFoldState() } };
    } catch (err) {
      return {
        error: (err as Error | undefined)?.message || 'Invalid request.',
        ...(err instanceof IrUnsupportedError ? { errorCode: 'unsupported_parameter' } : {}),
      };
    }
  },

  encodeJson(result: ExecutionResult): unknown {
    const folded = foldReasoningSummaryResponse(result.response!).response;
    const response = stripForeignSignatureResponse(
      folded, 'google-gemini', { dropOpaqueReasoning: true },
    ).response;
    return canonicalToGoogleResponseObject(response, result.modelUsed);
  },

  encodeStream(result: ExecutionResult): string[] {
    const encoder = new GoogleGeminiEventEncoder();
    const frames: string[] = [];
    const folded = foldReasoningSummaryResponse(result.response!).response;
    const response = stripForeignSignatureResponse(
      folded, 'google-gemini', { dropOpaqueReasoning: true },
    ).response;
    for (const raw of canonicalResponseToEvents(response)) {
      const event = foldReasoningSummaryEvent(raw);
      if (event === null) continue;
      const safe = stripForeignSignatureEvent(event, 'google-gemini', { dropOpaqueReasoning: true });
      if (safe === null) continue;
      for (const payload of encoder.encode(safe, result.modelUsed, response)) frames.push(sse(payload));
    }
    frames.push(buildChatOcrSummaryFrame(result));
    return frames;
  },

  encodeChunk(event: StreamEvent, ctx: ChatChunkContext): string | null {
    const state = ctx.state as GeminiSurfaceState | undefined;
    if (!state) return null;
    const folded = foldReasoningSummaryEvent(event, state.summaryFold);
    if (folded === null) return null;
    const safe = stripForeignSignatureEvent(folded, 'google-gemini', { dropOpaqueReasoning: true });
    if (safe === null) return null;
    const payloads = state.encoder.encode(safe, ctx.model);
    return payloads.length ? payloads.map(sse).join('') : null;
  },

  streamEnd(result: ExecutionResult, state: unknown): string[] {
    const frames: string[] = [];
    const encoder = (state as GeminiSurfaceState | undefined)?.encoder;
    const response = result.response;
    if (encoder && response) {
      const stripped = stripForeignSignatureResponse(
        foldReasoningSummaryResponse(response).response,
        'google-gemini',
        { dropOpaqueReasoning: true },
      ).response;
      for (const payload of encoder.encodeTerminal(stripped, result.modelUsed)) frames.push(sse(payload));
    }
    frames.push(buildChatOcrSummaryFrame(result));
    return frames;
  },

  resetStreamState(state: unknown): void {
    const s = state as GeminiSurfaceState | undefined;
    if (!s) return;
    s.encoder = new GoogleGeminiEventEncoder();
    s.summaryFold = createReasoningSummaryFoldState();
  },

  streamError(err: unknown): string | null {
    const e = err as { statusCode?: unknown; message?: string } | null | undefined;
    const statusCode = e?.statusCode;
    const status = typeof statusCode === 'number' && Number.isInteger(statusCode) && statusCode >= 400 && statusCode < 600
      ? statusCode
      : 500;
    return sse(geminiErrorBody(status, e?.message || 'Internal Router Error'));
  },

  errorBody(status: number, message: string, code?: string): unknown {
    return geminiErrorBody(status, message, code);
  },

  executionError(err: unknown): { status: number; body: unknown } {
    const e = err as { statusCode?: unknown; message?: string; name?: string; code?: string } | null | undefined;
    const statusCode = e?.statusCode;
    const status = typeof statusCode === 'number' && Number.isInteger(statusCode)
      && statusCode >= 400 && statusCode < 600 ? statusCode : 500;
    const code = e?.name === 'IrUnsupportedError' || e?.code === 'unsupported_parameter'
      ? 'unsupported_parameter'
      : undefined;
    return { status, body: geminiErrorBody(status, e?.message || 'Internal Router Error', code) };
  },
};
