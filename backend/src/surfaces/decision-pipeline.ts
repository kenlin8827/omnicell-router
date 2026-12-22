import { isModelAllowed, tierFromVirtualEntry } from '../auth/model-access.js';
import { loadConfig } from '../config/index.js';
import type { PipelineOrchestrator } from '../pipeline/orchestrator.js';
import { SessionManager } from '../session/session-manager.js';
import { emitClientRequest, captureKeyIdentity, setClientExchangeContext } from '../observability/http-exchange.js';
import { UpstreamEventContext } from '../observability/upstream-events.js';
import { NO_TURN } from '../capture/turn-boundary.js';
import { resolveClientRequestId, mintRequestId } from '../observability/request-identity.js';
import { runSystemoneDecision } from '../protocols/systemone/decide.js';
import { buildDecisionRequest, validateSystemoneRequest } from '../protocols/systemone/convert.js';
import type { ProviderRegistry } from '../providers/registry.js';
import { computeRequestCost } from '../metrics/request-cost.js';
import { getRateLimiter, credentialSubject, apiKeySubject } from '../ratelimit/rate-limiter.js';
import { UpstreamError, ClientAbortedError } from '../resilience/error-classifier.js';
import { IrUnsupportedError } from '../ir/errors.js';
import { buildSystemoneOcrHeaders } from './ocr-headers.js';
import { systemoneSurface } from './systemone.js';
import type { TransportContext } from './types.js';

/**
 * The decision pipeline — semantically verbatim move of the retired
 * routes/systemone.ts handler (contract §1.3), rewired onto TransportContext
 * so the Fastify /v1/systemone route and the MITM transport run the SAME protocol
 * logic. The executor (runSystemoneDecision) is untouched.
 *
 * CAPTURE: opt-in client-side emission, gated AFTER every 400/403/
 * 404/503 return and BEFORE execution — mirroring the chat path, where
 * orchestrator.process emits only past its own gates. `recorder.isEnabled()`
 * is the config gate (the single requestCapture.enabled master — default
 * OFF, the privacy opt-in); when it is
 * false this function never EMITS a capture event — the only accessor call
 * outside the gate is the pure `captureProcessContext()` read the rate-limit
 * key-identity lookup makes (returns the request handle, records nothing),
 * so the OFF path still produces zero events, byte-identical to the
 * structural capture exemption.
 * The FULL CHAIN is emitted: the client exchange AND — through the ctx passed
 * to the executor — the upstream call, whichever path serves it (native
 * vendor passthrough or the synthesized conversion call). FinOps
 * rows and trace records stay excluded.
 */
export async function runDecisionSurface(
  t: TransportContext,
  orchestrator: Pick<PipelineOrchestrator, 'getRegistry' | 'getCaptureRecorder' | 'getSessionManager'>,
  body: unknown
): Promise<void> {
  const registry: ProviderRegistry = orchestrator.getRegistry();
  const verdict = validateSystemoneRequest(body);
  if (!verdict.ok) {
    t.sendJson(400, systemoneSurface.errorBody(400, verdict.message, 'invalid_request_error'));
    return;
  }
  const sysBody = verdict.value;

  const rawModel = typeof sysBody.model === 'string' ? sysBody.model.trim() : '';
  // Virtual tier aliases (lite / plus / pro / ultra) resolve against the tier
  // pool below. Everything else keeps the plain stateless contract: a named
  // physical id, or bare 'auto'/omit falling back to `systemone.defaultModel`.
  const virtualTier = tierFromVirtualEntry(rawModel);

  let effective: string;
  if (virtualTier) {
    const tier = virtualTier;
    // Pool projection per the transport gate: 'key' → the key's policy;
    // 'exempt' → policy is undefined, so isModelAllowed admits everything
    // (same as today's keyless Fastify deploys). 404/403/503 stay EXPLICIT —
    // never a silent cross-tier fallback (frozen rule;
    // registry.getModelForTier would cross tiers, deliberately unused).
    const policy = t.access.policy;
    // The health-agnostic pool separates "tier not configured" (404) from
    // "nothing healthy" (503); the access filter then separates "policy
    // admits nothing" (403). Candidates are access-filtered BEFORE the
    // pick — mirroring the chat orchestrator — so a denied member never
    // blocks an allowed sibling in the same tier.
    const pool = registry.getCandidateModelsForTier(tier, false, { decisionSurface: true });
    if (pool.length === 0) {
      t.sendJson(
        404,
        systemoneSurface.errorBody(
          404,
          `No candidate model in tier '${tier}' (requested '${rawModel}').`,
          'model_not_found'
        )
      );
      return;
    }
    const allowed = pool.filter((m) => isModelAllowed(m.id, policy, tier));
    if (allowed.length === 0) {
      // Unreachable under an 'exempt' gate: undefined policy admits the whole
      // pool (allowed.length ≥ 1 after the 404 check), hence `policy!` is the
      // same non-null the retired route asserted on its Fastify `policy!`.
      t.sendJson(
        403,
        systemoneSurface.errorBody(
          403,
          `API key '${t.access.keyName}' is not allowed to use model '${rawModel}' (model policy: ${policy!.mode} [${policy!.models.join(', ')}])`,
          'model_not_allowed'
        )
      );
      return;
    }
    // Chain head of the healthy allowed pool (weight/priority order from
    // buildTierPoolEntries) — deterministic per pool state. The chat pool's
    // rotation strategies (`weighted_round_robin` / `round_robin`) are a
    // chat-surface nicety, not a decision-surface one.
    const healthyAllowed = registry
      .getCandidateModelsForTier(tier, true, { decisionSurface: true })
      .filter((m) => isModelAllowed(m.id, policy, tier));
    if (healthyAllowed.length === 0) {
      t.sendJson(
        503,
        systemoneSurface.errorBody(
          503,
          `No healthy model available in tier '${tier}' (requested '${rawModel}').`,
          'no_healthy_model'
        )
      );
      return;
    }
    effective = healthyAllowed[0].id;
  } else {
    effective =
      rawModel && rawModel !== 'auto'
        ? rawModel
        : (loadConfig().systemone?.defaultModel || '').trim();
    if (!effective) {
      t.sendJson(
        400,
        systemoneSurface.errorBody(
          400,
          'Invalid request: "model" is required (or configure systemone.defaultModel).',
          'model_required'
        )
      );
      return;
    }
  }

  // DOUBLE gate, order preserved from the retired route (alias first, then
  // physical). The PHYSICAL model that will actually serve must always be
  // admitted: 'auto' resolves to `systemone.defaultModel`, so
  // checking only the alias would let a key denied for that model reach it
  // via `auto` (tier-alias picks are admitted by construction — the pool was
  // already access-filtered — and re-checked here as the standing invariant).
  // A named alias is additionally checked as itself — mirroring the chat
  // surfaces, where an allow-mode key must name `auto` (or the tier alias)
  // explicitly, and a deny-mode key must not have the tier denied.
  // A false verdict means the 'key' gate ALREADY wrote its 403 (shared
  // makeModelAccessGuard envelope) — sending anything here would double-answer;
  // the 'exempt' gate answers true unconditionally.
  if (rawModel && rawModel !== effective && !t.access.enforce(rawModel)) {
    return;
  }
  if (!t.access.enforce(effective)) {
    return;
  }

  const model = registry.getModel(effective);
  if (!model) {
    t.sendJson(
      404,
      systemoneSurface.errorBody(404, `Model '${effective}' not found.`, 'model_not_found')
    );
    return;
  }

  // Capture — strictly after ALL gates above (400/403/404/503 returns emit
  // nothing, like the chat path) and before execution. Skipped whole when the
  // gate is off: zero events, byte-identical to the pre-capture path. The
  // client-side covers the gateway's OWN inbound exchange; the SAME identity
  // (requestId/sessionId) also seeds an UpstreamEventContext passed to the
  // executor, so the provider call (the native vendor call or the synthesized
  // conversion chat call, per the model's wire)
  // emits its request/response pair too — the full chain is visible
  // on one turn. No `purpose`: within this surface's own turn the upstream
  // events are unambiguous (unlike the judge decision exchange inside a CHAT turn).
  // The client-response event is finalized by the transport's terminal send
  // once the client ctx is registered — the same lazy-ctx mechanism the chat
  // path uses on both transports.
  const recorder = orchestrator.getCaptureRecorder();
  let upstreamEventContext: UpstreamEventContext | undefined;
  if (recorder.isEnabled()) {
    // Fail-open by CONTRACT, not just by construction: a broken capture
    // must never 500 the decision itself. Any throw in this block (future
    // callee edits included) is logged and the request proceeds unrecorded.
    try {
    const pctx = t.captureProcessContext();
    // Client correlation value: transport-captured headers first
    // (fastifyRequest / clientRequest), then the plain transport headers.
    // Optional (ADR-0021) — absent when the caller sent none; the gateway's
    // own request id is minted below.
    const traceHeaders = pctx.fastifyRequest?.headers ?? pctx.clientRequest?.headers ?? t.headers;
    const clientRequestId = traceHeaders
      ? resolveClientRequestId({ headers: traceHeaders }).clientRequestId
      : undefined;
    // Gateway-owned per-request id (ADR-0021) — the capture request-join key.
    const requestId = mintRequestId();
    // File name only. A header the caller already sent groups the archive
    // with that conversation; otherwise the request id names the file.
    // This does not resolve or register a session.
    const keyId = captureKeyIdentity(pctx.fastifyRequest ?? pctx.clientRequest)?.id;
    const decisionRequest = buildDecisionRequest(sysBody, effective);
    const sessionId = SessionManager.explicitSessionId(t.headers) ?? requestId;
    const conversationKey = SessionManager.conversationKey(decisionRequest.input, keyId) ?? undefined;
    const clientExchangeCtx = emitClientRequest({
      recorder,
      req: pctx.fastifyRequest ?? pctx.clientRequest,
      body: sysBody,
      sessionId,
      clientRequestId,
      requestId,
      model: effective,
      conversationKey,
      // This surface carries no user prompt: NO_TURN is the first-class value.
      turn: NO_TURN,
    });
    if (pctx.fastifyRequest) {
      setClientExchangeContext(pctx.fastifyRequest, clientExchangeCtx);
    } else if (pctx.onClientExchange) {
      pctx.onClientExchange(clientExchangeCtx);
    }
    // Upstream half shares the client-side identity. Set only AFTER the client
    // event durably landed — a client-side failure keeps both sides silent
    // (consistent pairing, no orphan upstream events).
    upstreamEventContext = new UpstreamEventContext({
      recorder,
      sessionId,
      clientRequestId,
      requestId,
      model: effective,
      apiKey: captureKeyIdentity(pctx.fastifyRequest),
      conversationKey,
      turn: NO_TURN,
    });
    } catch (captureErr) {
      // Non-fatal: decision proceeds unrecorded on any capture failure.
      t.logError(captureErr, 'systemone client-side capture failed (non-fatal)');
    }
  }

  // Outbound rate-limit accounting for this pool-free wire. The decision
  // executor bypasses executeCandidatePool (and the breaker) by contract, so
  // the limiter hooks live HERE — at the SURFACE, never in decide.ts (that
  // executor is shared with the routing judge, and internal calls stay unmetered
  // by policy). Serving identity: the default credential is the credential
  // registry.execute serves with when no selector is passed (registry
  // invariant), so no chain = nothing addressable = pure no-op degeneracy.
  // ONE dispatch per admitted decision: the executor's effort/conversion
  // repairs re-call the SAME candidate and must not re-consume the slot
  // ("counts dispatch decisions, not HTTP attempts" — rate-limiter.ts).
  const rlPrefix = registry.getCredentialChain(model.provider)?.[0]?.keyHashPrefix;
  const rlSubject = rlPrefix ? credentialSubject(model.provider, rlPrefix) : undefined;
  if (rlSubject) getRateLimiter().dispatch(rlSubject);

  const startedAt = Date.now();
  try {
    const decision = await runSystemoneDecision(registry, sysBody, model, {
      upstreamEventContext,
      // Client abort (transport-owned controller): the NATIVE path forwards it
      // into the upstream dial (real connection teardown), the CONVERTED path
      // uses it to suppress the post-abort repair retry — a second full chat
      // call for a client that is already gone is pure wasted spend.
      ...(t.clientAbortSignal?.() ? { signal: t.clientAbortSignal!() } : {}),
    });

    // Terminal usage facts on BOTH subjects (mirrors the chat wire's block).
    // Protocol usage: the converted path always maps prompt/completion into
    // input/output_tokens (convert.ts); an upstream that publishes no usage
    // records tokens/cost NOTHING for
    // this decision (the request slot was already consumed; same honesty as
    // failed chat turns). costUsd approximation: this wire has no cached/
    // reasoning split, so input bills at FULL input price — a deliberate
    // conservative over-count for budgets. A plugin that reported the vendor's
    // own committed cost (`vendorCostUsd`, stamped on the IR usage) is the
    // invoice, so it wins over that estimate here exactly as on the chat wire.
    const rlUsage = decision.response.usage
      ? {
          tokens:
            (decision.response.usage.input_tokens ?? 0) + (decision.response.usage.output_tokens ?? 0),
          costUsd: (decision.response.usage.vendorCostUsd as number | undefined) ??
            computeRequestCost(
              {
                inputTokens: decision.response.usage.input_tokens ?? 0,
                outputTokens: decision.response.usage.output_tokens ?? 0,
              },
              model.pricing
            ),
        }
      : undefined;
    if (rlUsage) {
      const rl = getRateLimiter();
      if (rlSubject) rl.recordUsage(rlSubject, rlUsage);
      const clientKeyId = captureKeyIdentity(t.captureProcessContext().fastifyRequest)?.id;
      if (clientKeyId) rl.recordUsage(apiKeySubject(clientKeyId), rlUsage);
    }

    // Unified X-OCR decision-surface header set (surfaces/ocr-headers.ts) —
    // exactly 3 keys; the latency is measured up to the moment the response
    // is ready.
    const ocrHeaders = buildSystemoneOcrHeaders(model.id, decision.upstreamKind, Date.now() - startedAt);
    t.sendJson(200, decision.response, ocrHeaders);
  } catch (err) {
    // Error policy verbatim: integer statusCode in [400,600) passes through,
    // else UpstreamError.status likewise, else 502; the code prefers the
    // executor's own systemoneCode tag, then the IR refusal code, then
    // upstream_error / api_error. A client abort is the client's own
    // departure, not a failed decision — no operator-visible ERROR for a
    // routine hang-up (the JSON send below is usually unreachable noise on a
    // dead socket, kept for transports whose socket outlives the signal).
    if (!(err instanceof ClientAbortedError)) {
      t.logError(err, 'System One request failed');
    }
    const status = errorStatus(err);
    const e = err as { message?: string; systemoneCode?: string } | null | undefined;
    t.sendJson(
      status,
      systemoneSurface.errorBody(
        status,
        e?.message || 'System One upstream failure',
        e?.systemoneCode || (err instanceof IrUnsupportedError
          ? err.code === 'context_length_exceeded' ? err.code : 'unsupported_parameter'
          : err instanceof UpstreamError ? 'upstream_error' : 'api_error')
      )
    );
  }
}

function errorStatus(err: unknown): number {
  const statusCode = (err as { statusCode?: unknown } | null | undefined)?.statusCode;
  if (typeof statusCode === 'number' && Number.isInteger(statusCode) && statusCode >= 400 && statusCode < 600) {
    return statusCode;
  }
  if (err instanceof UpstreamError && typeof err.status === 'number' && Number.isInteger(err.status) && err.status >= 400 && err.status < 600) {
    return err.status;
  }
  return 502;
}
