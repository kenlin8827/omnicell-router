import { randomUUID } from 'node:crypto';
import { isModelAllowed, isModelAllowedInTiers, tierFromVirtualEntry } from '../auth/model-access.js';
import { loadConfig } from '../config/index.js';
import {
  DEFAULT_SYSTEMONE_CHAIN_TIMEOUT_MS,
  JUDGE_MIN_ATTEMPT_MS,
  SYSTEMONE_CHAIN_TIMEOUT_MAX_MS,
  SYSTEMONE_CHAIN_TIMEOUT_MIN_MS,
  SYSTEMONE_MAX_ATTEMPTS,
} from '../config/defaults.js';
import type { ModelAccessConfig, ModelRegistration } from '../config/types.js';
import type { PipelineOrchestrator } from '../pipeline/orchestrator.js';
import { SessionManager } from '../session/session-manager.js';
import { emitClientRequest, captureKeyIdentity, setClientExchangeContext } from '../observability/http-exchange.js';
import { UpstreamEventContext } from '../observability/upstream-events.js';
import { NO_TURN } from '../capture/turn-boundary.js';
import { resolveClientRequestId, mintRequestId } from '../observability/request-identity.js';
import { runSystemoneDecision } from '../protocols/systemone/decide.js';
import { buildDecisionRequest, validateSystemoneRequest } from '../protocols/systemone/convert.js';
import { deciderCandidates } from '../providers/decider-candidates.js';
import type { ProviderRegistry } from '../providers/registry.js';
import { withheldMessage } from '../providers/withheld-models.js';
import { computeRequestCost } from '../metrics/request-cost.js';
import { getRateLimiter, credentialSubject, apiKeySubject } from '../ratelimit/rate-limiter.js';
import { UpstreamError, ClientAbortedError } from '../resilience/error-classifier.js';
import { IrUnsupportedError } from '../ir/errors.js';
import { buildSystemoneOcrHeaders } from './ocr-headers.js';
import { retryAfterHeaders } from './retry-after-headers.js';
import { retryAfterFromError } from '../utils/retry-after.js';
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
  // Ordered candidates for the walk below. One entry is the plain stateless
  // contract the surface has always had; more than one is the chain that stops a
  // dead decision model from silently costing the caller an error (ADR-0008 §7).
  let chain: ModelRegistration[] = [];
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
    const allowed = pool.filter((m) => isDecisionModelAllowed(registry, m, policy, tier));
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
    // The healthy allowed pool, in chain order (weight/priority from
    // buildTierPoolEntries) — deterministic per pool state, so the head is the
    // same model the surface always picked. The chat pool's rotation strategies
    // (`weighted_round_robin` / `round_robin`) are a chat-surface nicety, not a
    // decision-surface one. A dead head is now one failed candidate instead of
    // the tier's verdict, so the walk keeps the rest of the pool.
    const healthyAllowed = registry
      .getCandidateModelsForTier(tier, true, { decisionSurface: true })
      .filter((m) => isDecisionModelAllowed(registry, m, policy, tier))
      .slice(0, SYSTEMONE_MAX_ATTEMPTS);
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
    chain = healthyAllowed;
    effective = healthyAllowed[0].id;
  } else {
    const named =
      rawModel && rawModel !== 'auto'
        ? rawModel
        : (loadConfig().systemone?.defaultModel || '').trim();
    if (!named) {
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
    effective = named;
    // The same four spellings the routing judge accepts (ADR-0001 §4), through
    // the same resolver: a registered id is that model, a combo is its members in
    // config order, a tier alias is that rung's decision-surface pool, and a
    // `defaultModel` that itself names a combo or an alias resolves one level
    // deeper. Health ORDERs the chain and never admits; resolving it never
    // advances a combo rotation cursor, so a walk costs no serving slot.
    const expanded = deciderCandidates(registry, named, { defaultModel: named })
      .map((c) => c.model);
    // A chain must never be a way around the double gate below: every candidate
    // is admitted on its own multi-membership view, exactly as the chat pool
    // filters, so a key can only ever dial a model it could dial directly.
    const resolved = expanded.filter((m) => isModelAllowedInTiers(m.id, t.access.policy, registry.tiersOf(m)));
    const head = resolved[0];
    chain =
      head && resolved.length === 1 && sysBody.failover === true
        ? [head, ...failoverTail(registry, head, t.access.policy)].slice(0, SYSTEMONE_MAX_ATTEMPTS)
        : resolved.slice(0, SYSTEMONE_MAX_ATTEMPTS);
    // The denied verdict compares EXPANDED against FILTERED: `chain` is derived
    // from `resolved` alone, so `chain.length === 0 && resolved.length > 0` would
    // be unreachable and a fully denied name would fall through to the 404 below
    // — a "not found" the operator chases in the catalog for a model that exists.
    if (chain.length === 0 && expanded.length > 0) {
      // The name resolves, but this key may dial none of it: that is a policy
      // verdict, never a "not found" the operator would chase in the catalog.
      const deniedPolicy = t.access.policy!;
      t.sendJson(
        403,
        systemoneSurface.errorBody(
          403,
          `API key '${t.access.keyName}' is not allowed to use model '${named}' (model policy: ${deniedPolicy.mode} [${deniedPolicy.models.join(', ')}])`,
          'model_not_allowed'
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

  if (chain.length === 0) {
    // A known-but-withheld id (provider takedown, model disabled in the
    // catalog, provider with no credential, unroutable definition) says WHY it
    // is unavailable — the same attribution the chat addressing ladder gives,
    // so an operator never reads "not found" for a model that exists but was
    // deliberately taken out of routing. The error code stays `model_not_found`:
    // it is the surface's existing contract for an id with no candidate at all.
    const withheld = registry.withheldModel(effective);
    t.sendJson(
      404,
      systemoneSurface.errorBody(
        404,
        withheld ? withheldMessage(effective, withheld) : `Model '${effective}' not found.`,
        'model_not_found'
      )
    );
    return;
  }

  // Capture — strictly after ALL gates above (400/403/404/503 returns emit
  // nothing, like the chat path) and before execution. Skipped whole when the
  // gate is off: zero events, byte-identical to the pre-capture path. The
  // client-side covers the gateway's OWN inbound exchange; the SAME identity
  // (requestId/sessionId) also seeds one UpstreamEventContext PER DIAL, so every
  // candidate's call (the native vendor call or the synthesized conversion chat
  // call, per the model's wire)
  // emits its request/response pair too — the full chain is visible
  // on one turn. No `purpose`: within this surface's own turn the upstream
  // events are unambiguous (unlike the judge decision exchange inside a CHAT turn).
  // The client-response event is finalized by the transport's terminal send
  // once the client ctx is registered — the same lazy-ctx mechanism the chat
  // path uses on both transports.
  const recorder = orchestrator.getCaptureRecorder();
  let attemptCapture: ((modelId: string) => UpstreamEventContext) | undefined;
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
    // One identity, one context per dial: the recorder numbers upstream hops
    // inside a request identity, so a candidate that fails and hands over reads as
    // failover on ONE turn rather than as several requests, and each hop carries
    // the model that was actually dialled.
    const captureApiKey = captureKeyIdentity(pctx.fastifyRequest);
    attemptCapture = (modelId: string) =>
      new UpstreamEventContext({
        recorder,
        sessionId,
        clientRequestId,
        requestId,
        model: modelId,
        apiKey: captureApiKey,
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
  // ONE dispatch per candidate attempt: a successor is a DIFFERENT credential
  // making a real call, while the executor's effort/conversion repairs re-call the
  // SAME candidate and must not re-consume its slot ("counts dispatch decisions,
  // not HTTP attempts" — rate-limiter.ts). The CALLER's api-key window is untouched
  // by the walk — it was consumed once at admission (the `server.ts` preHandler),
  // and one decision is one decision no matter how many models the gateway needed
  // to answer it.
  const startedAt = Date.now();
  const timeoutMs = systemoneChainBudgetMs();
  // ONE deadline for the WHOLE chain (ADR-0008 §7): a candidate starts only while
  // what remains can still deliver its answer, so opening the chain costs no more
  // wall-clock than the single model it replaced. The controller also carries the
  // client's own departure: the NATIVE path forwards the signal into the upstream
  // dial (real connection teardown), the CONVERTED path uses it to suppress the
  // post-abort repair retry — a second full chat call for a client that is already
  // gone is pure wasted spend.
  const controller = new AbortController();
  const clientSignal = t.clientAbortSignal?.();
  const onClientAbort = () => controller.abort();
  if (clientSignal) {
    if (clientSignal.aborted) controller.abort();
    else clientSignal.addEventListener('abort', onClientAbort, { once: true });
  }
  let deadlineHit = false;
  const timer = setTimeout(() => {
    deadlineHit = true;
    controller.abort();
  }, timeoutMs);

  try {
    const tried: string[] = [];
    let lastError: unknown;
    let earliestWaitUntilMs: number | undefined;
    for (let index = 0; index < chain.length; index++) {
      const candidate = chain[index];
      // A candidate that cannot finish inside what is left is never started.
      if (index > 0 && Date.now() - startedAt + JUDGE_MIN_ATTEMPT_MS > timeoutMs) break;
      tried.push(candidate.id);
      // The dispatch subject is the credential the admission gate admits,
      // surfaced through `onAdmitted` before the dial (a multi-credential chain
      // spreads its selection, so the chain head is not a safe guess). A
      // breaker-exempt admission refusal never dials and never dispatches.
      let rlSubject: string | undefined;
      const attempt = await runSystemoneDecision(registry, sysBody, candidate, {
        upstreamEventContext: attemptCapture?.(candidate.id),
        signal: controller.signal,
        seed: randomUUID(),
        onAdmitted: (keyHashPrefix) => {
          if (!keyHashPrefix) return;
          rlSubject = credentialSubject(candidate.provider, keyHashPrefix);
          getRateLimiter().dispatch(rlSubject);
        },
      }).then(
        (result) => ({ ok: true as const, result }),
        (error: unknown) => ({ ok: false as const, error })
      );
      if (!attempt.ok) {
        const err = attempt.error;
        lastError = err;
        const attemptStatus = errorStatus(err);
        if (attemptStatus === 429 || attemptStatus === 503) {
          const stated = retryAfterFromError(err);
          if (stated !== undefined) {
            const until = Date.now() + stated * 1000;
            if (earliestWaitUntilMs === undefined || until < earliestWaitUntilMs) {
              earliestWaitUntilMs = until;
            }
          }
        }
        // The client hanging up is never a reason to dial again.
        if (!deadlineHit && (err instanceof ClientAbortedError || clientSignal?.aborted)) throw err;
        // An IR refusal is a verdict about THIS request — a parameter or a context
        // window the wire cannot carry — not about the model that reported it.
        // Walking on until some target quietly ACCEPTS the request by dropping that
        // parameter is the prompt-integrity breach AGENTS.md forbids, so it stays
        // explicit and the chain stops here.
        if (err instanceof IrUnsupportedError) throw err;
        if (deadlineHit) break;
        // One candidate is the contract the surface has always had: its failure
        // maps through the existing policy verbatim, unwrapped and un-listed.
        if (chain.length === 1) throw err;
        t.logError(err, `System One decision candidate '${candidate.id}' failed`);
        continue;
      }
      const decision = attempt.result;

      // Terminal usage facts on BOTH subjects (mirrors the chat wire's block), on
      // the credential that actually served: a failed candidate's spend was already
      // charged by its own dispatch, and the caller pays once.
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
                candidate.pricing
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
      // exactly 3 keys, and the model they name is the one that ANSWERED, not the
      // one the caller asked for; the latency is measured up to the moment the
      // response is ready.
      const ocrHeaders = buildSystemoneOcrHeaders(candidate.id, decision.upstreamKind, Date.now() - startedAt);
      t.sendJson(200, decision.response, ocrHeaders);
      return;
    }
    // Every candidate missed, or the budget ran out mid-chain. The caller asked for
    // a decision, so the answer says which models were dialled rather than
    // blaming one arbitrary hop.
    const lastMessage = (lastError as { message?: string } | undefined)?.message;
    const lastStatus = errorStatus(lastError);
    const chainRetryAfter =
      !deadlineHit && earliestWaitUntilMs !== undefined && earliestWaitUntilMs > Date.now()
        ? retryAfterHeaders({ retryAfterSeconds: (earliestWaitUntilMs - Date.now()) / 1000 }, 503)
        : !deadlineHit && earliestWaitUntilMs === undefined && (lastStatus === 429 || lastStatus === 503)
          ? retryAfterHeaders(lastError, lastStatus)
          : undefined;
    t.sendJson(
      503,
      systemoneSurface.errorBody(
        503,
        `No model in the decision chain could serve this request (tried: ${tried.join(' → ')}) — ${
          deadlineHit ? `chain budget ${timeoutMs}ms exhausted` : lastMessage || 'upstream failure'
        }`,
        'no_healthy_model'
      ),
      // Only propagate Retry-After from a 429/503 upstream wait (never from a
      // 400/401/402/500 lastError or a local chain-deadline timeout).
      chainRetryAfter
    );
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
      ),
      retryAfterHeaders(err, status)
    );
  } finally {
    clearTimeout(timer);
    if (clientSignal) clientSignal.removeEventListener('abort', onClientAbort);
  }
}

/**
 * Whole-chain budget for the decision surface: `systemone.timeoutMs`, or the
 * inbound request bound when unset, clamped into the operator-sane range. Read
 * here rather than sanitized in `config/index.ts` because the value writes nothing
 * to disk: a typo must degrade to a bounded chain, never refuse a hot-apply.
 * Exported because the console probe must not give up before this budget has
 * produced the surface's own verdict (`surfaces/systemone-probe.ts`).
 */
export function systemoneChainBudgetMs(): number {
  const raw = loadConfig().systemone?.timeoutMs;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
    return DEFAULT_SYSTEMONE_CHAIN_TIMEOUT_MS;
  }
  return Math.min(Math.max(Math.round(raw), SYSTEMONE_CHAIN_TIMEOUT_MIN_MS), SYSTEMONE_CHAIN_TIMEOUT_MAX_MS);
}

/**
 * The tail a NAMED physical model may fall through to, and only when the request
 * opted in (`failover: true`): that model's own home tier pools on the decision
 * wire, healthy, access-filtered, the named model excluded. No invented climb
 * beyond the pools a model belongs to — a substitute comes from where the named
 * model lives.
 */
function isDecisionModelAllowed(
  registry: ProviderRegistry,
  model: ModelRegistration,
  policy: ModelAccessConfig | undefined,
  tier: string
): boolean {
  const tiers = registry.tiersOf(model);
  return tiers.length > 0
    ? isModelAllowedInTiers(model.id, policy, tiers)
    : isModelAllowed(model.id, policy, tier);
}

function failoverTail(
  registry: ProviderRegistry,
  head: ModelRegistration,
  policy: ModelAccessConfig | undefined
): ModelRegistration[] {
  const tail: ModelRegistration[] = [];
  for (const tier of registry.tiersOf(head)) {
    for (const m of registry.getCandidateModelsForTier(tier, true, { decisionSurface: true })) {
      if (m.id === head.id || tail.some((x) => x.id === m.id)) continue;
      if (!isDecisionModelAllowed(registry, m, policy, tier)) continue;
      tail.push(m);
    }
  }
  return tail;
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
