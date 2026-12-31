import type { PipelineOrchestrator } from '../pipeline/orchestrator.js';
import type { StreamRelay, StreamRoutingFacts } from '../utils/stream-relay.js';
import { buildChatOcrHeaders, buildChatOcrRoutingHeaders, buildChatOcrSummaryFrame } from './ocr-headers.js';
import type { ChatSurface, SurfacePathContext, TransportContext } from './types.js';
import type { StreamEvent } from '../ir/types.js';
import { ClientAbortedError } from '../resilience/error-classifier.js';
import { streamingPosture } from '../pipeline/streaming-posture.js';
import { retryAfterHeaders } from './retry-after-headers.js';

/** Preserve synchronous sinks while serializing writes when the transport applies backpressure. */
function writeSseFrames(t: TransportContext, frames: Iterable<string>): void | Promise<void> {
  let pending: Promise<void> | undefined;
  for (const frame of frames) {
    if (pending) {
      pending = pending.then(() => t.writeSseChunk(frame));
      continue;
    }
    const result = t.writeSseChunk(frame);
    if (result) pending = Promise.resolve(result);
  }
  return pending;
}

/**
 * The frozen execution order for every chat-shaped wire (contract §1.3).
 * Steps 1-4 deliberately precede orchestrator.process — and therefore
 * precede capture: a parse-400 or a gate-403 never produces capture events
 * on either side (today's behavior, two-sided invariant).
 *
 *   parse → 400 → gate → process → headers → afterResult → terminal send
 *
 * The terminal send is exactly ONE of beginSse+writeSseChunk*+endSse or
 * sendJson (TransportContext's terminal-send discipline).
 *
 * STREAMED EXCEPTION: on a relayed turn (client `stream:true` on a surface that
 * can frame upstream chunks) the headers flush and the frames are written
 * INSIDE `process`, because the whole point is that the client sees bytes
 * before the turn completes. A surface carrying `afterResult` may relay only
 * when it also supplies `streamStart` — its ids must be minted at parse time,
 * since the hook itself runs after the turn. Two consequences are encoded
 * rather than accidental:
 *  - the header block carries routing facts only; completion facts ride the
 *    trailing `ocr-summary` comment on every chat-shaped wire (chat places it
 *    before `[DONE]`; anthropic and responses place it after their terminal
 *    event);
 *  - a failure after the first byte ends the stream WITHOUT `[DONE]`. A wire
 *    may send an in-band failure frame; no separate JSON response or retry.
 */
export async function runChatSurface(
  t: TransportContext,
  surface: ChatSurface,
  orchestrator: Pick<PipelineOrchestrator, 'process'>,
  body: unknown
): Promise<void> {
  // 1. Parse — protocol-level shape check only; model resolution stays with the orchestrator.
  // Authentication precedes parsing. Capture context must wait until admission.
  const apiKeyId = t.access.kind === 'key' ? t.access.keyId : undefined;
  const parsed = surface.parse(body, { ...pathContextOf(t.url), ...(apiKeyId ? { apiKeyId } : {}) });

  // 2. Invalid body → 400 through the surface envelope (no headers staged).
  if (parsed.error) {
    t.sendJson(400, surface.errorBody(400, parsed.error, parsed.errorCode));
    return;
  }
  // SurfaceParseResult invariant: exactly one of error/request is set.
  const request = parsed.request!;

  // 3. Gate model: trimmed client name or 'auto'.
  const gateModel = request.model?.trim() || 'auto';

  // 4. Per-key model access gate — on a false verdict the gate has ALREADY
  //    written the 403; sending anything here would double-answer.
  if (!t.access.enforce(gateModel)) {
    return;
  }

  // 5. Client stream mode (streaming.client.mode — ADR-0008 §1). `deny`
  //    refuses an SSE ask before anything reaches the orchestrator (no
  //    capture event: this is a pre-process 400, same class as parse/gate);
  //    `always` answers in SSE even when the client sent `stream: false`,
  //    which for a surface without a chunk encoder means its buffered SSE
  //    frame sequence (`encodeStream`) rather than a JSON body.
  const clientStreamMode = streamingPosture().client;
  if (request.stream === true && clientStreamMode === 'deny') {
    t.sendJson(
      400,
      surface.errorBody(
        400,
        'Streaming is disabled by this gateway (streaming.client.mode: deny). Resend with "stream": false.'
      )
    );
    return;
  }
  const wantsStream = !surface.bufferedOnly && (clientStreamMode === 'always' || request.stream === true);

  // 5b. Streaming relay — offered when the response is SSE AND the surface
  //    can frame an upstream chunk one-for-one. A surface with `afterResult`
  //    is excluded unless it ALSO declares `streamStart`: that hook needs the
  //    completed result, which does not exist yet at the first byte, so its
  //    state (response id / message item id) must already be minted by parse.
  //    The orchestrator still decides whether to USE the relay (wire capability
  //    / assertion cascade / mock mode / upstream transport mode) — when it
  //    does not, no byte is written and the buffered send below runs as before.
  const includeUsage = request.streamOptions?.includeUsage === true;
  let streamed = false;
  let stagedFacts: StreamRoutingFacts | undefined;
  let relay: StreamRelay | undefined;
  const chunkCtx = (): { model: string; includeUsage: boolean; state: unknown } => ({
    model: stagedFacts?.modelUsed || gateModel,
    includeUsage,
    state: parsed.state,
  });
  if (wantsStream && surface.encodeChunk && (!surface.afterResult || surface.streamStart)) {
    relay = {
      stageRouting(facts) {
        stagedFacts = facts;
        // Pre-commit failover: reset per-attempt encoder state before a new
        // candidate emits so zero-byte events from a failed earlier attempt can
        // never leak ids, sequence numbers, usage or dedup keys into this turn.
        if (!streamed) surface.resetStreamState?.(parsed.state);
      },
      onChunk(chunk) {
        // Encode BEFORE committing HTTP 200 SSE headers:
        // 1) If encodeChunk throws before any wire byte is emitted, `committed`
        //    stays false so the client gets a clean JSON error (or failover).
        // 2) Lifecycle-only opening events that emit no bytes (e.g. response.created
        //    on Chat/Anthropic/Gemini) never lock in an empty HTTP 200 stream.
        const frame = isTerminalStreamEvent(chunk) ? null : surface.encodeChunk!(chunk, chunkCtx());
        const opening: string[] = [];
        if (!streamed) {
          const startFrames = surface.streamStart?.(parsed.state, chunkCtx()) ?? [];
          if (frame === null && startFrames.length === 0) return;
          streamed = true;
          // Headers flush with the first byte, so only the ROUTING half of the
          // X-OCR set is legal here; completion facts come in the summary frame.
          t.beginSse(buildChatOcrRoutingHeaders(stagedFacts ?? {}, gateModel));
          // Responses wire: created / in_progress / output_item.added /
          // content_part.added must precede EVERY delta, and their ids were
          // minted by parse (afterResult has not run yet).
          opening.push(...startFrames);
        }
        if (frame !== null) opening.push(frame);
        return writeSseFrames(t, opening);
      },
      get committed() {
        return streamed;
      },
    };
  }

  try {
    // 6. Execute. captureProcessContext() carries the transport-specific
    //    capture fields (Fastify: fastifyRequest) so this pipeline stays
    //    transport-neutral.
    const result = await orchestrator.process(
      request,
      {
        clientIp: t.clientIp,
        headers: t.headers,
        wire: surface.wire,
        modelAccess: t.access.policy,
        // Response shape actually written (client ask OR `client.mode: always`):
        // the orchestrator stamps it on the trace so the console can tag the
        // inbound side without re-deriving the posture.
        clientStream: wantsStream,
        // Capture keeps the client's protocol envelope; IR belongs to routing
        // and execution, never to the inbound wire archive.
        clientBody: body,
        nativeChain: surface.nativeChainPolicy?.(parsed.state),
        // A client that disconnected mid-stream leaves the upstream draining into
        // a dead socket. This probe lets the snapshot plane record such a turn as
        // `aborted` rather than `completed` (ADR-0040). Transport-owned so a
        // non-Fastify transport may omit it.
        isClientGone: () => t.isClientGone(),
        // Sticky variant for the snapshot plane (ADR-0040): "the client left at
        // some point during this turn" — still true after the upstream drained.
        ...(t.didClientLeave ? { didClientLeave: () => t.didClientLeave!() } : {}),
        // Client-abort signal (transport-owned controller): aborted = the
        // orchestrator cancels the upstream dial instead of draining it, so
        // provider-side generation stops and the spend stops with it. Absent
        // for transports that offer no signal (legacy drain behavior).
        ...(t.clientAbortSignal?.() ? { signal: t.clientAbortSignal!() } : {}),
        ...t.captureProcessContext(),
      },
      relay
    );

    if (streamed) {
      // The relayed turn still produced an accumulated result. Run the hook
      // now (before the closing frames) so the id in `response.created` is the
      // same one the store persists — the buffered path runs it at step 7c.
      surface.afterResult?.(result, parsed.state);
      if (surface.streamEnd) {
        await writeSseFrames(t, surface.streamEnd(result, parsed.state, chunkCtx()));
      } else {
        // Fallback when a surface defines no streamEnd. The summary precedes
        // [DONE]; most parsers stop reading at [DONE]. Chat, Anthropic and
        // Responses all define streamEnd and do not take this branch.
        await writeSseFrames(t, [
          buildChatOcrSummaryFrame(result),
          'data: [DONE]\n\n',
        ]);
      }
      t.endSse();
      return;
    }

    // 7b. Unified X-OCR header set (surfaces/ocr-headers.ts) — staged once for
    //    the non-stream wire + the capture hook's getHeaders(), and spread
    //    verbatim into writeHead on the buffered SSE wire.
    const headers = buildChatOcrHeaders(result, gateModel);

    // 7c. Surface hook strictly BEFORE the first response byte (responses
    //    wire: RespStore.append so the id resolves when created fires).
    surface.afterResult?.(result, parsed.state);

    // 8. Terminal send. `wantsStream` = the client's typed `stream` ask OR
    //    `client.mode: always`. The C-3 normalization still governs the ASK:
    //    a non-boolean truthy `stream` value takes the JSON path unless the
    //    operator forced SSE, matching the MITM transport and the typed contract.
    if (wantsStream) {
      // Encode BEFORE beginSse: if encodeStream ever throws, the catch's
      // JSON error send still owns a clean (header-less) response. Sending
      // SSE headers first would DOUBLE-TERMINATE — a 200 event-stream
      // preamble followed by an error JSON body on the same wire (the
      // pre-refactor path shared this defect; ordering fixes it).
      const chunks = surface.encodeStream(result, parsed.state);
      t.beginSse(headers);
      await writeSseFrames(t, chunks);
      t.endSse();
    } else {
      t.sendJson(200, surface.encodeJson(result, parsed.state), headers);
    }
  } catch (err: unknown) {
    if (streamed) {
      // Headers are committed. Do not send a second HTTP response or retry;
      // report the failure in-band when the wire supports it, then close.
      // A client abort is client state, not an execution failure — a routine
      // hang-up must not surface as an operator-visible ERROR with stack.
      if (!(err instanceof ClientAbortedError)) {
        t.logError(err, 'Streamed chat execution failed after the first byte');
      }
      try {
        if (!(err instanceof ClientAbortedError) && surface.streamError && !t.isClientGone()) {
          const frame = surface.streamError(err, parsed.state);
          if (frame !== null) await t.writeSseChunk(frame);
        }
      } catch (writeErr) {
        t.logError(writeErr, 'Failed to send SSE error frame');
      } finally {
        t.endSse();
      }
      return;
    }
    // Execution failure: log loudly, map through the surface's own error
    // policy, one terminal JSON send — except a client abort, which is the
    // client's own departure, not a failed execution (the socket is usually
    // already gone; the JSON send is unreachable noise).
    if (!(err instanceof ClientAbortedError)) {
      t.logError(err, 'Chat completion execution failed');
    }
    const mapped = surface.executionError(err);
    // The upstream's stated wait rides out with the refusal when nothing else
    // could serve the turn, so the client's own retry loop waits the right
    // amount instead of guessing (see retry-after-headers.ts).
    t.sendJson(mapped.status, mapped.body, retryAfterHeaders(err, mapped.status));
  }
}

/**
 * Split the transport's request target into the path context `parse` receives.
 * Deliberately dumb (no decoding, no normalization): the wire's own converter
 * knows which of its paths are meaningful, and a percent-decode here would
 * invent a canonical form neither transport promises.
 */
function pathContextOf(url: string): SurfacePathContext {
  const q = url.indexOf('?');
  return q === -1 ? { path: url, query: '' } : { path: url.slice(0, q), query: url.slice(q + 1) };
}

function isTerminalStreamEvent(event: StreamEvent): boolean {
  return event.type === 'response.completed'
    || event.type === 'response.incomplete'
    || event.type === 'response.failed';
}
