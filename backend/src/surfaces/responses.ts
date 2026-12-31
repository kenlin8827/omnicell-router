import path from 'node:path';
import type { ExecutionResult } from '../types/router.js';
import type { CanonicalRequest, InputItem, StreamEvent } from '../ir/types.js';
import { responsesRequestToIR, responsesToolToWire } from '../ir/adapters/openai-responses.js';
import {
  OpenAIResponsesEventEncoder,
  canonicalToResponsesObject,
  newResponseMessageId,
  newResponseStreamSequence,
  responsesEventFrame,
  type ResponsesEcho,
} from '../ir/adapters/openai-responses-output.js';
import { canonicalResponseToEvents } from '../ir/stream.js';
import { stripForeignSignatureEvent, stripForeignSignatureResponse } from '../ir/signature-issuer.js';
import { IrUnsupportedError } from '../ir/errors.js';
import { getEnvPaths } from '../config/env.js';
import { loadConfig } from '../config/index.js';
import type { ResponsesChainConfig } from '../config/types.js';
import { RespStore, compactionFingerprint, isCompactionBarrier, isCompactionTrigger, newResponseId, truncateAtMostRecentBarrier, type RespNode } from '../session/resp-store.js';
import { buildChatOcrSummaryFrame } from './ocr-headers.js';
import type { ChatSurface, ChatChunkContext, SurfaceParseResult } from './types.js';

let respStore = new RespStore();
let retentionTimer: ReturnType<typeof setInterval> | undefined;
const RESPONSE_CHAIN_SWEEP_MS = 10 * 60 * 1000;
const RESPONSE_CHAIN_FLUSH_TIMEOUT_MS = 2_000;
let storeConfigured = false;
let recoveryIndexReadable = false;

export function ensureResponsesStoreConfigured(): void {
  if (storeConfigured) return;
  storeConfigured = true;
  try {
    const chainCfg = loadConfig().responsesChain;
    const stats = respStore.enablePersistence({
      filePath: path.join(getEnvPaths().dataDir, 'responses-chain.jsonl'),
      retentionDays: chainCfg?.retentionDays,
      maxTotalMB: chainCfg?.maxTotalMB,
      maxMemoryMB: chainCfg?.maxMemoryMB,
      maxPinnedChains: chainCfg?.maxPinnedChains,
    });
    recoveryIndexReadable = !stats.recoveryDisabled;
    retentionTimer = setInterval(() => respStore.purgeExpired(), RESPONSE_CHAIN_SWEEP_MS);
    retentionTimer.unref?.();
    if (stats.recoveryDisabled) {
      console.warn('[responses] recovery log unreadable — this process keeps Responses continuity in memory only.');
      return;
    }
    console.log(
      `[responses] recovery log active: indexed ${stats.loaded} nodes, warmed ${respStore.size} ` +
        `(${stats.expired} expired, ${stats.malformed} malformed skipped) from responses-chain.jsonl.`
    );
  } catch (err) {
    console.warn(
      `[responses] recovery log failed to initialize (${(err as Error).message}) — continuing memory-only.`
    );
  }
}

export function __resetResponsesSurfaceForTests(filePath?: string): void {
  if (retentionTimer) clearInterval(retentionTimer);
  retentionTimer = undefined;
  respStore = new RespStore();
  // Mark configured so `onReady` cannot re-enable persistence at the sandbox
  // env's dataDir behind a test's back; the test opts in via `filePath`.
  storeConfigured = true;
  recoveryIndexReadable = !filePath || !respStore.enablePersistence({ filePath }).recoveryDisabled;
}

/** Bound restarts on a stalled disk without losing queued writes on normal exits. */
export async function flushResponsesRecoveryLog(): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      respStore.flushPersistence(),
      new Promise<void>((resolve) => { timer = setTimeout(resolve, RESPONSE_CHAIN_FLUSH_TIMEOUT_MS); }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Scope a gateway key without persisting its secret; anonymous access is separate. */
function responseOwner(apiKeyId?: string): string {
  return apiKeyId ? `key:${apiKeyId}` : 'anonymous';
}

/** Session ownership check for key-scoped session APIs; old unowned records do not match. */
export function hasResponseChainForSession(sessionId: string, apiKeyId?: string): boolean {
  ensureResponsesStoreConfigured();
  return respStore.hasSessionForOwner(sessionId, responseOwner(apiKeyId));
}

/** Whether any Responses chain node exists for this session under any owner. */
export function hasResponseChainForAnyOwner(sessionId: string): boolean {
  ensureResponsesStoreConfigured();
  return respStore.hasSessionForAnyOwner(sessionId);
}

/** Distinct named gateway key IDs recorded on Responses chain nodes for this session. */
export function responseChainOwners(sessionId: string): Set<string> {
  ensureResponsesStoreConfigured();
  if (!recoveryIndexReadable) throw new Error('Responses recovery index is unavailable.');
  const keyIds = new Set<string>();
  for (const owner of respStore.sessionOwners(sessionId)) {
    if (owner.startsWith('key:')) keyIds.add(owner.slice(4));
  }
  return keyIds;
}

/**
 * Only a node that POSITIVELY names another principal blocks a session delete.
 * An unowned node (written before ownership existed) is unattributable and
 * never blocks — refusing it would make every pre-upgrade session undeletable.
 */
export function hasOtherResponseChainOwner(sessionId: string, apiKeyId?: string): boolean {
  ensureResponsesStoreConfigured();
  return !recoveryIndexReadable || respStore.hasSessionForOtherOwner(sessionId, responseOwner(apiKeyId));
}

/**
 * Console session delete cascade: drop this principal's `previous_response_id`
 * nodes (plus the unattributable legacy ones) from memory and the recovery log.
 * Returns the number of nodes removed; a live chain degrades fail-visible
 * (400 full-resend), which is the documented posture for a missing parent.
 */
export function purgeResponseChainForSessionOwner(sessionId: string, apiKeyId?: string): number {
  ensureResponsesStoreConfigured();
  return respStore.deleteBySession(sessionId, responseOwner(apiKeyId));
}

export function clearResponseChains(): void {
  ensureResponsesStoreConfigured();
  respStore.clear();
}

/** Hot-apply `ops.responsesChain` changes after a config save. */
export function applyResponsesChainConfig(cfg?: ResponsesChainConfig): void {
  ensureResponsesStoreConfigured();
  respStore.applyConfig(cfg);
}

/** Recovery-log view for the admin chain-state endpoint; undefined while memory-only. */
export function responsesChainStats(): ReturnType<RespStore['persistenceStats']> {
  ensureResponsesStoreConfigured();
  return respStore.persistenceStats();
}

interface ResponsesState {
  owner: string;
  delta: InputItem[];
  sessionIdBind: string | undefined;
  parent: string | null;
  respId: string;
  messageId: string;
  store: boolean;
  echo: ResponsesEcho;
  seq: import('../ir/adapters/openai-responses-output.js').ResponsesStreamSequence;
  encoder: OpenAIResponsesEventEncoder;
}

const PREVIOUS_NOT_FOUND_PREFIX = 'Unknown previous_response_id "';

function previousNotFoundMessage(id: string, incompleteHistory = false): string {
  if (incompleteHistory) {
    return PREVIOUS_NOT_FOUND_PREFIX + id + '" (required history is missing). Resend the full conversation input.';
  }
  return `${PREVIOUS_NOT_FOUND_PREFIX}${id}" (expired, evicted, or never retained). Resend the full conversation input.`;
}

function gatewayUnsupported(body: Record<string, any>): string | null {
  if (body.conversation !== undefined && body.conversation !== null) {
    return 'Unsupported parameter: "conversation" — the Conversations API is not implemented by this gateway; send the full conversation "input" on every turn and omit "conversation".';
  }
  if (body.background === true) {
    return 'Unsupported parameter: "background" — this gateway has no asynchronous execution or polling endpoint; omit "background".';
  }
  if (body.truncation === 'auto') {
    return 'Unsupported parameter: "truncation" — automatic context trimming is not implemented; shorten the input or send "truncation": "disabled".';
  }
  return null;
}

function echoOf(request: CanonicalRequest, raw: Record<string, any>): ResponsesEcho {
  return {
    instructions: request.instructions ?? null,
    metadata: request.metadata ?? null,
    temperature: request.generation?.temperature ?? null,
    top_p: request.generation?.topP ?? null,
    max_output_tokens: request.generation?.maxOutputTokens ?? null,
    tool_choice: raw.tool_choice ?? 'auto',
    parallel_tool_calls: request.parallelToolCalls ?? true,
    previous_response_id: request.previousResponseId ?? null,
    service_tier: request.serviceTier ?? null,
    tools: request.tools?.map(responsesToolToWire) ?? [],
    text: raw.text ?? { format: { type: 'text' } },
    reasoning: raw.reasoning ?? null,
    truncation: raw.truncation ?? 'disabled',
    background: raw.background ?? false,
    include: request.include ?? [],
    prompt: raw.prompt ?? null,
    conversation: raw.conversation ?? null,
    safety_identifier: request.safetyIdentifier ?? null,
  };
}

function isWireItem(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function exactResponsesItem(payload: Record<string, unknown>): InputItem {
  return { type: 'extension', protocol: 'openai-responses', wireExact: true, payload };
}

export const responsesSurface: ChatSurface = {
  wire: 'openai-responses',
  exec: 'chat-pipeline',
  capture: true,
  routePath: '/v1/responses',
  detectSuffix: '/v1/responses',

  parse(body: unknown, pathCtx): SurfaceParseResult {
    ensureResponsesStoreConfigured();
    const owner = responseOwner(pathCtx?.apiKeyId);
    const raw = (body ?? {}) as Record<string, any>;
    const unsupported = gatewayUnsupported(raw);
    if (unsupported) return { error: unsupported, errorCode: 'unsupported_parameter' };
    let parsed: CanonicalRequest;
    try {
      parsed = responsesRequestToIR(raw);
    } catch (err) {
      return {
        error: (err as Error | undefined)?.message || 'Invalid input items.',
        ...(err instanceof IrUnsupportedError ? { errorCode: 'unsupported_parameter' } : {}),
      };
    }
    const triggerIndex = parsed.input.findIndex(isCompactionTrigger);
    if (triggerIndex !== -1 && triggerIndex !== parsed.input.length - 1) {
      return { error: 'compaction_trigger must appear once, as the last input item.', errorCode: 'unsupported_parameter' };
    }
    // An explicit stateless window may include retained items before its
    // compaction record. Its caller is responsible for selecting the window.
    const preserveWindow = !parsed.previousResponseId &&
      triggerIndex === -1 && parsed.input.length > 1 && parsed.input.some(isCompactionBarrier) &&
      Array.isArray(raw.input) && raw.input.every(isWireItem);
    const delta = preserveWindow ? raw.input.map(exactResponsesItem) : parsed.input;
    // A fresh barrier makes the preceding history irrelevant, including a
    // missing ancestor of an otherwise recognized previous response.
    let input = truncateAtMostRecentBarrier(delta);
    let sessionIdBind: string | undefined;
    let compactionOrigin: CanonicalRequest['responsesCompactionOrigin'];
    if (parsed.previousResponseId) {
      if (input !== delta) {
        const previous = respStore.getOwned(parsed.previousResponseId, owner);
        if (!previous) return { error: previousNotFoundMessage(parsed.previousResponseId) };
        sessionIdBind = previous.sessionId;
      } else {
        const built = respStore.buildInput(parsed.previousResponseId, owner);
        if (!built) {
          return { error: previousNotFoundMessage(parsed.previousResponseId, respStore.getOwned(parsed.previousResponseId, owner) !== undefined) };
        }
        input = [...built.input, ...delta];
        sessionIdBind = built.sessionId;
        compactionOrigin = built.compactionOrigin;
      }
    }
    // ADR-0050 §3: a client's live delta can itself carry pre-barrier history
    // (emulated-compaction clients keep pre-compaction messages around). The
    // trailing `compaction_trigger` directive is KEPT here — native v2
    // upstreams expect it as the input tail; buildInput drops it on replay.
    compactionOrigin ??= respStore.compactionOriginOf(input, owner);
    const request: CanonicalRequest = { ...parsed, input, ...(compactionOrigin ? { responsesCompactionOrigin: compactionOrigin } : {}) };
    // These controls describe the gateway-owned emulation, not an upstream call.
    // The gateway owns the response ID chain. Native compaction works with
    // stateless upstream input and does not require a second response store.
    if (raw.store === false || request.contextManagement || input.some(isCompactionTrigger)) request.store = false;
    else delete request.store;
    delete request.previousResponseId;
    delete request.background;
    delete request.truncation;
    if (sessionIdBind) request.routerOptions = { ...request.routerOptions, sessionId: sessionIdBind };

    const respId = newResponseId();
    const messageId = newResponseMessageId();
    const store = raw.store !== false;
    const echo = echoOf(parsed, raw);
    const seq = newResponseStreamSequence();
    return {
      request,
      state: {
        delta, sessionIdBind, owner, parent: parsed.previousResponseId ?? null,
        respId, messageId, store, echo, seq,
        encoder: new OpenAIResponsesEventEncoder(respId, messageId, seq, store, echo),
      } satisfies ResponsesState,
    };
  },

  nativeChainPolicy(state: unknown): { retention?: boolean; previousResponseId?: boolean } {
    const s = state as ResponsesState;
    return { retention: s.store && !s.parent, previousResponseId: Boolean(s.parent) };
  },

  afterResult(result: ExecutionResult, state: unknown): void {
    // Never persist failed turns into RespStore — otherwise previous_response_id
    // chains would inherit broken or incomplete output.
    if (result.response?.status === 'failed') return;
    const s = state as ResponsesState;
    const node: RespNode = {
      v: 3,
      id: s.respId,
      parent: s.parent,
      sessionId: result.sessionId || s.sessionIdBind || '',
      owner: s.owner,
      model: result.modelUsed,
      input: s.delta,
      output: result.response?.output ?? [],
      compactionOrigin: result.responsesCompactionOrigin,
      createdAt: Date.now(),
    };
    if (s.store) respStore.append(node);
  },

  encodeJson(result: ExecutionResult, state: unknown): unknown {
    const s = state as ResponsesState;
    const response = stripForeignSignatureResponse(result.response!, 'openai-responses').response;
    return canonicalToResponsesObject(response, {
      respId: s.respId, messageId: s.messageId,
    }, result.modelUsed, s.store, s.echo);
  },

  encodeStream(result: ExecutionResult, state: unknown): string[] {
    const s = state as ResponsesState;
    const frames: string[] = [];
    const response = stripForeignSignatureResponse(result.response!, 'openai-responses').response;
    for (const event of canonicalResponseToEvents(response)) {
      for (const payload of s.encoder.encode(event, result.modelUsed, response)) {
        frames.push(responsesEventFrame(payload));
      }
    }
    // Mirror chat: buffered SSE (no relay) never calls streamEnd, so the
    // trailing observation comment has to ride encodeStream itself.
    frames.push(buildChatOcrSummaryFrame(result));
    return frames;
  },

  // Relay capability marker required by runChatSurface when afterResult is
  // defined; response.created / response.in_progress frames are emitted by
  // OpenAIResponsesEventEncoder upon receiving the initial IR event.
  streamStart(): string[] {
    return [];
  },

  encodeChunk(event: StreamEvent, ctx: ChatChunkContext): string | null {
    const s = ctx.state as ResponsesState | undefined;
    if (!s) return null;
    const safe = stripForeignSignatureEvent(event, 'openai-responses');
    if (safe === null) return null;
    const payloads = s.encoder.encode(safe, ctx.model);
    return payloads.length ? payloads.map(responsesEventFrame).join('') : null;
  },

  streamEnd(result: ExecutionResult, state: unknown): string[] {
    const s = state as ResponsesState;
    const response = stripForeignSignatureResponse(result.response!, 'openai-responses').response;
    const event: StreamEvent = response.status === 'failed'
      ? {
          type: 'response.failed',
          reason: response.reason,
          ...(response.error ? { error: response.error } : {}),
        }
      : response.status === 'incomplete'
        ? { type: 'response.incomplete', reason: response.reason }
        : { type: 'response.completed' };
    return [
      ...s.encoder.encode(event, result.modelUsed, response).map(responsesEventFrame),
      buildChatOcrSummaryFrame(result),
    ];
  },

  resetStreamState(state: unknown): void {
    const s = state as ResponsesState | undefined;
    if (!s) return;
    s.seq = newResponseStreamSequence();
    s.encoder = new OpenAIResponsesEventEncoder(s.respId, s.messageId, s.seq, s.store, s.echo);
  },

  streamError(err: unknown, state?: unknown): string | null {
    const s = state as ResponsesState | undefined;
    const mapped = responsesSurface.executionError(err);
    const body = mapped.body as { error?: { message?: string; code?: string } } | undefined;
    return responsesEventFrame({
      ...(s ? { sequence_number: s.seq.value++ } : {}),
      type: 'error',
      code: body?.error?.code ?? 'upstream_error',
      message: body?.error?.message ?? 'Upstream execution failed.',
      param: null,
    });
  },

  errorBody(_status: number, message: string, code?: string): unknown {
    const resolved = code ?? (message.startsWith(PREVIOUS_NOT_FOUND_PREFIX) ? 'previous_response_not_found' : undefined);
    return { error: { message, type: 'invalid_request_error', code: resolved } };
  },

  executionError(err: unknown): { status: number; body: unknown } {
    const e = err as { statusCode?: unknown; message?: string; name?: string; code?: string } | null | undefined;
    const statusCode = e?.statusCode;
    // Every integer status in the HTTP error range is the upstream's verdict and
    // travels verbatim — the SAME window the chat, anthropic and gemini surfaces
    // honour, because a client that receives 503 with `Retry-After` sleeps the
    // stated wait and retries on its own (RFC 9110 §10.2.3/§15.6.4), while a
    // synthesized 502 erases both the status and that wait. Only a status that is
    // not an integer in 400–599 (a junk `statusCode`, a thrown plain Error) is
    // replaced by the surface's own 502 upstream_error.
    if (typeof statusCode === 'number' && Number.isInteger(statusCode) && statusCode >= 400 && statusCode <= 599) {
      if (statusCode < 500) {
        return {
          status: statusCode,
          body: {
            error: {
              message: e?.message || 'Bad request.',
              type: 'invalid_request_error',
              code: e?.code === 'context_length_exceeded' ? e.code
                : e?.name === 'IrUnsupportedError' ? 'unsupported_parameter' : 'invalid_request_error',
            },
          },
        };
      }
      return {
        status: statusCode,
        body: {
          error: {
            message: e?.message || 'Upstream execution failed.',
            type: 'invalid_request_error',
            code: 'upstream_error',
          },
        },
      };
    }
    return {
      status: 502,
      body: {
        error: {
          message: e?.message || 'Upstream execution failed.',
          type: 'invalid_request_error',
          code: 'upstream_error',
        },
      },
    };
  },
};

/** The compact endpoint returns a caller-managed input window as JSON. */
export const responsesCompactSurface: ChatSurface = {
  wire: 'openai-responses',
  exec: 'chat-pipeline',
  capture: true,
  routePath: '/v1/responses/compact',
  detectSuffix: '/v1/responses/compact',
  bufferedOnly: true,
  errorBody: responsesSurface.errorBody,
  executionError: responsesSurface.executionError,
  parse(body: unknown, pathCtx): SurfaceParseResult {
    ensureResponsesStoreConfigured();
    const owner = responseOwner(pathCtx?.apiKeyId);
    if (!isWireItem(body)) return { error: 'Expected a Responses compact request object.' };
    const { model, stream, input, previous_response_id: parent, ...fields } = body;
    if (stream !== undefined && stream !== false) {
      return { error: 'Responses compact only supports JSON responses.', errorCode: 'unsupported_parameter' };
    }
    if (model != null && typeof model !== 'string') return { error: 'Expected a model name.' };
    if (parent != null && (typeof parent !== 'string' || parent.length === 0)) {
      return { error: 'Expected a previous_response_id string.' };
    }
    if (fields.conversation != null || fields.router_options != null) {
      return { error: 'Responses compact accepts inline input or a gateway previous_response_id.', errorCode: 'unsupported_parameter' };
    }
    let items: InputItem[] = [];
    if (typeof input === 'string' && input.length) {
      items = [{ type: 'message', role: 'user', content: [{ type: 'text', text: input }] }];
    } else if (Array.isArray(input) && input.every(isWireItem)) {
      items = input.map(exactResponsesItem);
    } else if (input != null) {
      return { error: 'Expected Responses input text or an array of input items.' };
    }
    if (typeof parent === 'string') {
      const history = respStore.buildInput(parent, owner);
      if (!history) return { error: previousNotFoundMessage(parent, respStore.getOwned(parent, owner) !== undefined) };
      items = [...history.input, ...items];
      if (!items.length) return { error: 'Responses compact requires input history.' };
      return {
        request: {
          model: typeof model === 'string' ? model : 'auto', stream: false, input: items,
          responsesCompact: fields,
          responsesCompactionOrigin: respStore.compactionOriginOf(items, owner) ?? (items.length === history.input.length ? history.compactionOrigin : undefined),
          ...(history.sessionId ? { routerOptions: { sessionId: history.sessionId } } : {}),
        }, state: { owner },
      };
    }
    if (!items.length) return { error: 'Responses compact requires input history.' };
    return { request: {
      model: typeof model === 'string' ? model : 'auto', stream: false, input: items, responsesCompact: fields,
      responsesCompactionOrigin: respStore.compactionOriginOf(items, owner),
    }, state: { owner } };
  },
  afterResult(result: ExecutionResult, state: unknown): void {
    const owner = (state as { owner?: string } | undefined)?.owner;
    const response = result.response?.vendor?.['openai-responses']?.compactedResponse;
    if (!owner || !isWireItem(response) || !Array.isArray(response.output) || !result.responsesCompactionOrigin) return;
    const compactionKeys = response.output.flatMap(item => {
      const fingerprint = compactionFingerprint(item);
      return fingerprint ? [fingerprint] : [];
    });
    if (compactionKeys.length) respStore.append({
      v: 3, id: newResponseId(), parent: null, sessionId: result.sessionId || '', owner, model: result.modelUsed,
      input: [], output: [], createdAt: Date.now(), compactionKeys, compactionOrigin: result.responsesCompactionOrigin,
    });
  },
  encodeJson(result: ExecutionResult): unknown {
    const response = result.response?.vendor?.['openai-responses']?.compactedResponse;
    if (!response) throw new Error('Selected upstream did not return a compacted Responses window.');
    return response;
  },
  encodeStream(): string[] {
    throw new Error('Responses compact only supports JSON responses.');
  },
};
