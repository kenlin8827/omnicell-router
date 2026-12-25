import type { FastifyReply, FastifyRequest } from 'fastify';
import { getModelAccessPolicy, makeModelAccessGuard } from '../auth/model-access.js';
import type { ClientExchangeContext } from '../observability/http-exchange.js';
import {
  appendClientResponseChunk,
  markClientResponseStreamStart,
  emitClientResponse,
  getClientExchangeContext,
} from '../observability/http-exchange.js';
import type { PipelineOrchestrator } from '../pipeline/orchestrator.js';
import type { ApiKeyConfig } from '../config/types.js';
import type { TransportContext } from './types.js';
import { createClientStreamWatchdog, writeWithBackpressure, type ClientStreamWatchdog } from './transport-backpressure.js';

/**
 * Fastify transport (step-3c form): explicit capture inside the terminal
 * sends, replacing server.ts's global onSend/onResponse/onRequest hooks.
 *
 * Emitted-event FIELD SOURCES are unchanged (contract §4): non-stream =
 * reply.statusCode + reply.getHeaders(); stream = the beginSse mirror map —
 * reply.getHeaders() merges the staged X-OCR set over the raw writeHead map,
 * exactly what the old finalization hook read. Only the EMISSION MOMENT
 * moves: onResponse (after the socket flush) → synchronously after send,
 * before flush, behind the responded dedup. The abort listener is the old
 * onRequest-close hook migrated verbatim (writableEnded → responded →
 * isEnabled triple guard, lazy ctx read — the exchange ctx only exists once
 * orchestrator.process has attached it, so it MUST be read at event time).
 */
export function createFastifyTransport(
  req: FastifyRequest,
  reply: FastifyReply,
  orchestrator: Pick<PipelineOrchestrator, 'getRegistry'>
): TransportContext {
  // authInfo is attached by the auth preHandler (validateApiKey's result);
  // Fastify's request type has no declaration for it — typed view, not any.
  const keyConfig: ApiKeyConfig | undefined =
    (req as FastifyRequest & { authInfo?: { keyConfig?: ApiKeyConfig } }).authInfo?.keyConfig;
  // The guard sends its own 403 envelope on denial (shared across all transports).
  const guard = makeModelAccessGuard(orchestrator.getRegistry());

  // Stashed at beginSse exactly where the old handler read it — the capture
  // ctx exists only after process() attached it (capture enabled) — undefined
  // silently disables the chunk accumulation, mirroring `if (sseCtx)`.
  let sseCtx: ClientExchangeContext | undefined;
  // Set by the migrated close listener (see below) — the isClientGone signal.
  let closed = false;
  /**
   * STICKY disconnect flag (ADR-0040). `closed` is only written when the close
   * lands BEFORE the response finished, which is right for capture. But the
   * snapshot plane asks "did the client ever go away during this turn?" AFTER the
   * upstream drained — by then the socket is a normal closed socket and
   * `destroyed` no longer distinguishes a peer that hung up mid-stream from one
   * that received the whole answer. So latch THAT fact here, on the same event,
   * and expose it separately: a turn whose client left mid-stream is `aborted`
   * even though the upstream finished.
   */
  let clientLeftMidStream = false;
  // Stall deadline for the SSE transport, set at beginSse (see
  // `createClientStreamWatchdog`): a peer that stops draining and never reports
  // close would otherwise park the exchange — and its terminal capture event —
  // behind an awaited write that nothing can cancel.
  let sseWatchdog: ClientStreamWatchdog | undefined;
  /**
   * Transport-owned abort for the in-flight turn. Everything that proves the
   * client left before a complete response (close listener, SSE stall watchdog,
   * failed write) aborts this controller; the pipeline threads its signal into
   * the provider dials so the UPSTREAM connection is torn down — the API-level
   * cancel that stops provider-side generation and its spend. Aborted ONLY on
   * client-departure evidence, never on a transport timer of its own: the
   * orchestrator treats `signal.aborted` as a client fact.
   */
  const clientAbortController = new AbortController();
  const abortForClientDeparture = () => {
    if (!clientAbortController.signal.aborted) clientAbortController.abort();
  };

  // Client-abort capture — server.ts's onRequest hook, migrated verbatim:
  // when the socket closes before the response finishes, no terminal send
  // may double-answer, so if no response event was emitted yet, record a
  // synthetic 499 (nginx convention for client-closed connection) and every
  // request event stays paired. NB: Fastify's `onClose` application hook is
  // server-shutdown, NOT this. On Bun 'close' never fires on premature
  // disconnect (ingress-proxy.test.ts:360 is the runtime spec), which is why
  // the terminal sends ALSO consult isClientGone() below.
  reply.raw.on('close', () => {
    sseWatchdog?.stop();
    // writableEnded = response fully written — a later socket close (e.g.
    // keep-alive teardown) must not synthesize a 499 for a completed 200 or
    // mark the client gone.
    if (reply.raw.writableEnded) return;
    closed = true;
    // Latch the mid-stream departure for the snapshot plane (ADR-0040). This is
    // the Node-runtime path; on Bun the event does not fire, so the terminal
    // sends also consult `isClientGone()` below — the only cross-runtime probe.
    clientLeftMidStream = true;
    abortForClientDeparture();
    const ctx = getClientExchangeContext(req);
    if (ctx && !ctx.pending.responded && ctx.recorder.isEnabled()) {
      emitClientResponse(ctx, {
        statusCode: 499,
        statusMessage: 'Client Closed Request',
        getHeader: () => undefined,
      });
    }
  });

  // Bun fires no reliable 'close'/'aborted' after the response is dead —
  // the migrated listener covers Node; `isClientGone` is the only cross-runtime
  // probe this transport can offer (used by the terminal sends).
  const isClientGone = () => closed || reply.raw.destroyed || reply.raw.socket?.destroyed === true;

  // Fastify's per-request pino child — the one error sink for this transport.
  const logError = (err: unknown, message: string) => {
    req.log.error(err, message);
  };

  // Terminal-send finalize (contract §1.5): one emit decision per response —
  // real status when the socket lived, synthetic 499 when the client was
  // already gone. `responded` dedup lives inside emitClientResponse; the
  // isEnabled gate + ctx presence check live here (no ctx ⇒ pre-process 400
  // or capture-off ⇒ nothing to pair).
  const finalizeCapture = (view: Parameters<typeof emitClientResponse>[1], gone = isClientGone()) => {
    const ctx = getClientExchangeContext(req);
    if (!ctx || !ctx.recorder.isEnabled()) return;
    if (gone) {
      emitClientResponse(ctx, {
        statusCode: 499,
        statusMessage: 'Client Closed Request',
        getHeader: () => undefined,
      });
    } else {
      emitClientResponse(ctx, view);
    }
  };

  const transport: TransportContext = {
    method: req.method,
    url: req.url,
    headers: req.headers,
    clientIp: req.ip,

    access: {
      kind: 'key',
      keyId: keyConfig?.id,
      keyName: keyConfig?.name ?? '',
      policy: getModelAccessPolicy(keyConfig),
      enforce: (requestedModel: string) => guard(req, reply, requestedModel),
    },

    captureProcessContext: () => ({ fastifyRequest: req }),

    sendJson: (status, payload, headers) => {
      // Serialize ONCE; the string passthrough keeps Fastify from running
      // its own serializer twice and gives the capture the exact wire bytes.
      let serialized: string;
      try {
        serialized = JSON.stringify(payload);
      } catch (err) {
        logError(err, 'Fastify sendJson payload serialization failed');
        serialized = '{"error":{"message":"Internal Router Error","type":"api_error"}}';
      }
      // Stage headers BEFORE send — the same points the old hook chain saw:
      // explicit content-type (previously the serializer's default) + the
      // X-OCR set, so reply.getHeaders() (capture map) and the wire agree.
      reply.header('content-type', 'application/json; charset=utf-8');
      if (headers) {
        for (const [k, v] of Object.entries(headers)) {
          reply.header(k, v);
        }
      }
      // send() settles asynchronously; on a dead socket its rejection would
      // otherwise be unhandled and bypass Fastify's error logging — route it
      // to this transport's one error sink. Promise.resolve assimilates the
      // thenable reply (FastifyReply types .then but not .catch). The call
      // stays synchronous here: exactly ONE terminal send per request
      // (contract §1.5), and the capture stash + finalize below still run
      // in send-order.
      const goneBeforeSend = isClientGone();
      Promise.resolve(reply.status(status).send(serialized)).catch((err: unknown) => logError(err, 'Fastify sendJson reply.send rejected'));
      const ctx = getClientExchangeContext(req);
      if (ctx) {
        appendClientResponseChunk(ctx, serialized);
      }
      // view=reply: statusCode + getHeaders() — the old onResponse source.
      finalizeCapture(reply, goneBeforeSend);
    },

    beginSse: (headers) => {
      // Mirror-map: reply.header() staging is what today's pre-branch loop
      // did for BOTH wires, and the capture finalize reads reply.getHeaders()
      // — skipping it would strip X-OCR from the stream's capture event.
      for (const [k, v] of Object.entries(headers)) {
        reply.header(k, v);
      }
      // Literal order preserved: Node writes headers in object key order.
      // Dead-peer guard mirrors transport-node-http.ts (R-3): Bun's socket
      // layer surfaces write errors as synchronous 'ERR_STREAM_DESTROYED'-
      // style throws on dead peers — a throw here would reach chat-pipeline's
      // catch, whose JSON error send would DOUBLE-TERMINATE the SSE wire.
      try {
        reply.raw.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'Access-Control-Allow-Origin': '*',
          ...headers,
        });
      } catch (err) {
        logError(err, 'Fastify beginSse writeHead failed');
      }
      sseCtx = getClientExchangeContext(req);
      sseWatchdog = createClientStreamWatchdog({
        onStall: (idleTimeoutMs) => {
          // No frame left the box for a whole idle budget: treat the peer as
          // gone (a later 200 would be a lie), close the socket so the parked
          // relay wakes on a failing write, and finalize the exchange now —
          // this timer is the only actor that can, when the pipeline itself is
          // the thing that is suspended.
          logError(
            new Error(`No SSE frame reached the client for ${idleTimeoutMs}ms — closing the exchange`),
            'Fastify SSE client transport stalled'
          );
          closed = true;
          clientLeftMidStream = true;
          abortForClientDeparture();
          try {
            reply.raw.destroy();
          } catch {
            // Already destroyed: exactly the state we are asserting.
          }
          finalizeCapture(reply);
        },
      });
    },

    writeSseChunk: (chunk) => {
      // SSE bypasses Fastify's serializer, so the capture stash stays here —
      // per chunk, exactly like the old handler (the [DONE] frame is the
      // last chunk, so it lands in the capture too, same as before).
      if (sseCtx) {
        markClientResponseStreamStart(sseCtx);
        appendClientResponseChunk(sseCtx, chunk);
      }
      sseWatchdog?.progress();
      if (isClientGone()) {
        clientLeftMidStream = true;
        abortForClientDeparture();
        return;
      }
      return writeWithBackpressure(reply.raw, chunk, (err) => {
        clientLeftMidStream = true;
        abortForClientDeparture();
        logError(err, 'Fastify writeSseChunk failed');
      });
    },

    endSse: () => {
      sseWatchdog?.stop();
      const goneBeforeEnd = isClientGone();
      try {
        reply.raw.end();
      } catch (err) {
        logError(err, 'Fastify endSse failed');
      }
      // Synchronous finalize replaces the old post-flush onResponse emit.
      // view=reply keeps the same sources (statusCode + merged getHeaders()).
      finalizeCapture(reply, goneBeforeEnd);
    },

    relayUpstream: (up) => {
      // Verbatim origin relay (direct transports): bypass Fastify's serializer and
      // pipe the origin bytes onto the raw reply — the capture stash sees the
      // same bytes the client receives (contract §1.5: one terminal send).
      try {
        reply.raw.writeHead(up.statusCode || 502, up.statusMessage, up.headers as Record<string, string | string[]>);
      } catch (err) {
        logError(err, 'Fastify relayUpstream writeHead failed');
        up.stream.on('error', () => { });
        try { up.stream.destroy(); } catch { }
        finalizeCapture(reply);
        return;
      }
      const ctx = getClientExchangeContext(req);
      up.stream.on('data', (chunk: Buffer) => {
        if (ctx) appendClientResponseChunk(ctx, chunk.toString('utf8'));
      });
      reply.raw.once('close', () => {
        if (!reply.raw.writableEnded) {
          try { up.stream.destroy(); } catch { }
        }
      });
      // Register 'end' BEFORE pipe() so finalizeCapture evaluates isClientGone()
      // before pipe's internal onend listener calls reply.raw.end()/destroy().
      up.stream.on('end', () => {
        finalizeCapture(reply);
      });
      up.stream.pipe(reply.raw);
      up.stream.on('error', () => {
        try {
          reply.raw.destroy();
        } catch { }
        finalizeCapture(reply);
      });
    },

    isClientGone,
    /**
     * STICKY "did the client leave during this turn" (ADR-0040). True only when a
     * runtime signal actually fired (Node `close`); on Bun nothing fires, so this
     * stays false and the snapshot cannot tell an aborted turn from a completed
     * one — a documented runtime limitation, not a silent hole.
     */
    didClientLeave: () => clientLeftMidStream,
    clientAbortSignal: () => clientAbortController.signal,
    logError,
  };

  return transport;
}
