/**
 * System One decision execution — ONE implementation shared by every caller.
 *
 * Path selection is wire-driven (ADR-0008 §7): wire 'systemone' models
 * (npm '@ai-sdk/typesafe-ai') serve via NATIVE vendor passthrough
 * (native.ts); every chat-wire model serves via protocol conversion — one
 * JSON-constrained chat completion carries all questions; the reply is
 * normalized back into the System One answers shape (probabilities are
 * best-effort estimates).
 *
 * Shared by the /v1/systemone route (client-facing) and the routing judge router
 * routing judge (internal). Keeping one executor means the vendor-error effort
 * calibration below — the subtle part — is tuned once and benefits both.
 */
import { randomUUID } from 'node:crypto';
import { ProviderRegistry } from '../../providers/registry.js';
import type { UpstreamEventContext } from '../../providers/base.js';
import { ModelRegistration } from '../../config/types.js';
import type { CanonicalRequest, CanonicalResponse, InputItem } from '../../ir/types.js';
import { capabilitiesFor } from '../../ir/capabilities.js';
import { IrUnsupportedError } from '../../ir/errors.js';
import { streamErrorHttpStatus } from '../../ir/stream-error-classification.js';
import { EFFORT_LADDER, ReasoningEffort } from '../../types/router.js';
import { SystemoneRequest, SystemoneResponse } from './types.js';
import { nativeSystemoneDecision } from './native.js';
import {
  buildDecisionRequest,
  canonicalOutputText,
  decisionReasoningEffort,
  synthesizeSystemoneResponse,
  type SystemoneSynthesis,
} from './convert.js';
import { ClientAbortedError, ErrorClassifier, UpstreamError } from '../../resilience/error-classifier.js';

const CONVERSION_REPAIR_ATTEMPTS = 1;

export interface SystemoneDecision {
  response: SystemoneResponse;
  /**
   * Which path served the call: 'native' = wire 'systemone' vendor passthrough
   * (npm '@ai-sdk/typesafe-ai', ADR-0008 §7); 'converted' = chat-model
   * protocol conversion. Rides X-OCR-Systemone-Upstream.
   */
  upstreamKind: 'converted' | 'native';
  /**
   * The credential the admission gate actually admitted for this call
   * (keyHashPrefix), so callers meter the dialed credential instead of guessing
   * the chain head. Undefined = chain-less provider (baked key).
   */
  credentialKeyHashPrefix?: string;
}

/**
 * Per-model effort preference learned at runtime.
 * A level = the pin that last worked; 'omit' = the upstream rejects the
 * field entirely, stop sending it. Populated by executeDecision's rejection
 * fallback — vendor enums can contradict the catalog's coarse capability
 * flag (e.g. Alibaba accepts only low|high|max while the model is declared
 * thinking-capable). Process-lifetime; a gateway restart re-probes once.
 */
const effortPreferenceByModel = new Map<string, ReasoningEffort | 'omit'>();

/**
 * Initial max_tokens pin for the conversion path. The old hard-coded 4096
 * truncated decision calls: thinking models spend their completion budget on
 * reasoning FIRST, so a big candidate set could exhaust 4096 before a single
 * answer token was emitted — the classic "conversion failed: not a single
 * valid JSON object". Generous headroom; an upstream with a lower hard cap
 * rejects the value and the fallback below drops the field entirely (the
 * vendor's own default applies).
 */
const DECISION_MAX_TOKENS = 16384;

/**
 * Models whose upstream rejected the max_tokens pin outright. The fallback is
 * a single omit — the vendor then applies its own default / model maximum —
 * so the learned fact is a boolean per model, not a value. Process-lifetime,
 * like the other learned pins.
 */
const maxTokensRejectedByModel = new Set<string>();

/**
 * Per-model JSON-mode preference learned at runtime — true (or absent) = send
 * `response_format: { type: 'json_object' }`; false = the upstream rejected
 * the field, never send it again. Several OpenAI-compatible vendors (older
 * vLLM builds, some proxies, smaller vendor APIs) hard-400 on response_format
 * they don't implement; the prompt already carries the full JSON contract and
 * the synthesizer tolerates fences and surrounding prose, so the field is an
 * optimization, not a requirement. Same process-lifetime shape as the other
 * learned pins; a gateway restart re-probes once.
 */
const jsonModePreferenceByModel = new Map<string, boolean>();

/** Did the upstream reject our reasoning/thinking effort parameter/value? */
function isEffortRejection(err: any): boolean {
  if (!(err instanceof UpstreamError)) return false;
  if (err.status !== 400 && err.status !== 422) return false;
  return /reasoning[._]effort|thinking[_\s.]?budget|thinkingConfig|budget_tokens/i.test(
    `${err.message || ''} ${err.errorBody || ''}`
  );
}

/**
 * Did the upstream reject our `max_tokens` / `max_output_tokens` / `maxOutputTokens`
 * parameter/value? The token context is required: a bare "too large" / "maximum … tokens"
 * belongs to a CONTEXT-length 400 (dropping max tokens cannot fix that), so matching it
 * only buys a wasted retry.
 */
function isMaxTokensRejection(err: any): boolean {
  if (!(err instanceof UpstreamError)) return false;
  if (err.status !== 400 && err.status !== 422) return false;
  return /max(?:[_\s-]?(?:output|completion))?[_\s-]?tokens|maxOutputTokens|(?:completion|output)\s+tokens|too many tokens/i.test(
    `${err.message || ''} ${err.errorBody || ''}`
  );
}

/** Did the upstream reject our JSON-mode (`response_format` / `text.format` / `responseMimeType`) parameter? */
function isJsonModeRejection(err: any): boolean {
  if (err instanceof IrUnsupportedError && err.code === 'response_format') return true;
  if (!(err instanceof UpstreamError)) return false;
  if (err.status !== 400 && err.status !== 422) return false;
  return /response_format|text\.format|response_?mime_?type|json_object|json mode/i.test(
    `${err.message || ''} ${err.errorBody || ''}`
  );
}

function primaryWireOf(model: Pick<ModelRegistration, 'wire' | 'protocols'>): string {
  return model.wire ?? model.protocols?.[0] ?? 'openai-chat';
}

/**
 * Ladder levels the vendor's error message enumerates as acceptable
 * (e.g. "'reasoning_effort' must be one of: 'low', 'high', 'max'").
 * Excludes the value we just tried; returns them ordered lowest → highest.
 * This is the "look at what the upstream actually supports" signal — there
 * is no query API for the real enum, but a rejection usually discloses it.
 */
const EFFORT_MENTION_RE = new RegExp(`\\b(${EFFORT_LADDER.join('|')})\\b`, 'gi');

function parseMentionedEfforts(errorText: string, exclude: ReasoningEffort, disableable?: boolean): ReasoningEffort[] {
  const found = new Set<ReasoningEffort>();
  for (const token of errorText.match(EFFORT_MENTION_RE) || []) {
    const level = token.toLowerCase() as ReasoningEffort;
    if (level === exclude) continue;
    // An always-think model's vendor may still ENUMERATE `none` in a generic
    // rejection string; learning it would memoize thinking-off for the process
    // lifetime and bypass the capability strip (ADR-0035). Withhold it here.
    if (disableable === false && level === 'none') continue;
    found.add(level);
  }
  return [...found].sort((a, b) => EFFORT_LADDER.indexOf(a) - EFFORT_LADDER.indexOf(b));
}

/** The pin to attempt for a model: memoized learning first, then capability. */
function plannedEffort(model: ModelRegistration): ReasoningEffort | 'omit' {
  const memo = effortPreferenceByModel.get(model.id);
  if (memo) return memo;
  return decisionReasoningEffort(model) ?? 'omit';
}

/**
 * ONE consuming admission gate for a logical decision call: central credential
 * selection, DISABLED/SUSPECT defense and the breaker gate (HALF_OPEN probe
 * slot). The admitted credential serves every wire call of the logical call —
 * pin repairs and the output-conversion repair included — and the caller
 * records ONE breaker outcome for the whole logical call.
 */
function admitDecision(
  registry: ProviderRegistry,
  model: ModelRegistration,
  onAdmitted?: (keyHashPrefix: string | undefined) => void,
  seed?: string,
): string | undefined {
  const admitted = registry.admitExecution(model, seed ?? randomUUID());
  const credentialPrefix = admitted.keyHashPrefix;
  onAdmitted?.(credentialPrefix);
  return credentialPrefix;
}

/** ONE breaker failure for a logical decision call (skipped on caller abort
 *  and breaker-exempt admission refusals, like every consuming gate). */
function recordDecisionFailure(
  registry: ProviderRegistry,
  model: ModelRegistration,
  err: unknown,
  signal: AbortSignal | undefined,
  credentialPrefix: string | undefined,
): void {
  if (signal?.aborted) return;
  const breakerExempt =
    err !== null && typeof err === 'object' && 'breakerExempt' in err && err.breakerExempt === true;
  if (breakerExempt) return;
  const diagnosis = ErrorClassifier.classify(err, model.id, model.provider);
  registry
    .getCircuitBreakerManager()
    .recordFailureScoped(
      model.id,
      diagnosis,
      model.provider,
      credentialPrefix,
      registry.getCredentialChain(model.provider)?.map((c) => c.keyHashPrefix)
    );
}

/**
 * Run the wire calls of one decision attempt on an ALREADY-admitted credential,
 * downgrading a rejected pin when the upstream rejects it. Three learnable
 * pins, each with its own fallback chain:
 * - `reasoning_effort`: the retry target is learned from the vendor's own
 *   error ("must be one of: 'low', 'high', 'max'") → its LOWEST allowed
 *   level; when the message doesn't enumerate, the conservative chain
 *   applies ('none' → 'low' → omit).
 * - `max_tokens`: one downgrade → omit the field entirely (the vendor then
 *   applies its own default; its cap is the real limit either way).
 * - `response_format` (JSON mode): one downgrade → omit the field entirely
 *   (the system prompt carries the JSON contract; the synthesizer tolerates
 *   fences and prose, so the constraint is an optimization, not a need).
 * Accepted preferences are memoized per model so later calls go straight to
 * them. Each pin gets at most one repair, so a call is bounded by the initial
 * attempt plus the effort ladder (≤2 re-pins) plus max_tokens and
 * response_format (one omit each) — at most 5 wire calls, and any rejection
 * the fallbacks do not cover rethrows immediately. A rejected pin is repair
 * evidence, not a breaker failure — the caller owns the consuming admission
 * gate and the ONE breaker outcome for the logical decision call.
 *
 * `upstreamEventContext` is the archive label for the call, or undefined
 * when capture is off. Every attempt, including pin-repair re-pins, is a
 * real wire call and gets its own event pair. The executor is not given a
 * conversation id: this call is a routing decision, not the user's session.
 */
async function executeDecision(
  registry: ProviderRegistry,
  model: ModelRegistration,
  request: CanonicalRequest,
  credentialPrefix: string | undefined,
  signal?: AbortSignal,
  upstreamEventContext?: UpstreamEventContext,
): Promise<CanonicalResponse> {
  let attemptRequest = request;
  let rejections = 0;
  for (;;) {
    try {
      const response = await registry.execute(
        attemptRequest,
        model,
        upstreamEventContext,
        credentialPrefix,
        undefined,
        undefined,
        'systemone',
        signal
      );
      if (response.status === 'failed') {
        const streamErr = new UpstreamError({
          message: response.error?.message || response.reason || 'Upstream stream failed.',
          status: streamErrorHttpStatus(response.error?.code),
          provider: model.provider,
          modelId: model.id,
        });
        if (credentialPrefix) {
          streamErr.usedCredentialKeyHashPrefix = credentialPrefix;
        }
        throw streamErr;
      }
      return response;
    } catch (err: any) {
      const attemptedEffort = attemptRequest.reasoning?.effort as ReasoningEffort | undefined;
      const attemptedMaxTokens = attemptRequest.generation?.maxOutputTokens;
      if (signal?.aborted) throw err;
      let retry: CanonicalRequest | undefined;
      if (attemptedEffort && isEffortRejection(err)) {
        rejections += 1;
        let next: ReasoningEffort | 'omit';
        if (rejections >= 2) next = 'omit';
        else {
          const mentioned = parseMentionedEfforts(err.errorBody || '', attemptedEffort, model.reasoningDisableable);
          next = mentioned.length > 0 ? mentioned[0]! : attemptedEffort === 'none' ? 'low' : 'omit';
        }
        // Never memoize thinking-off for an always-think model (ADR-0035): the
        // learned pin would otherwise send `none` on every later decision call.
        if (next === 'none' && model.reasoningDisableable === false) next = 'omit';
        effortPreferenceByModel.set(model.id, next);
        console.warn(`[systemone] upstream rejected reasoning_effort '${attemptedEffort}' for model '${model.id}' — downgrading the pin to '${next}'`);
        const reasoning = { ...attemptRequest.reasoning };
        if (next === 'omit') delete reasoning.effort;
        else reasoning.effort = next;
        retry = { ...attemptRequest, reasoning: Object.keys(reasoning).length ? reasoning : undefined };
      } else if (attemptedMaxTokens !== undefined && isMaxTokensRejection(err)) {
        rejections += 1;
        maxTokensRejectedByModel.add(model.id);
        console.warn(`[systemone] upstream rejected max_tokens ${attemptedMaxTokens} for model '${model.id}' — omitting the field (vendor default applies)`);
        const generation = { ...attemptRequest.generation };
        delete generation.maxOutputTokens;
        retry = { ...attemptRequest, generation: Object.keys(generation).length ? generation : undefined };
      } else if (attemptRequest.text?.format && isJsonModeRejection(err)) {
        rejections += 1;
        jsonModePreferenceByModel.set(model.id, false);
        console.warn(`[systemone] upstream rejected response_format json_object for model '${model.id}' — retrying without it (the prompt carries the JSON contract)`);
        const text = { ...attemptRequest.text };
        delete text.format;
        retry = { ...attemptRequest, text: Object.keys(text).length ? text : undefined };
      }
      if (!retry) throw err;
      attemptRequest = retry;
    }
  }
}

async function convertViaChatModel(
  registry: ProviderRegistry,
  body: SystemoneRequest,
  model: ModelRegistration,
  signal?: AbortSignal,
  upstreamEventContext?: UpstreamEventContext,
  onAdmitted?: (keyHashPrefix: string | undefined) => void,
  seed?: string,
): Promise<{ response: SystemoneResponse; credentialKeyHashPrefix: string | undefined }> {
  const build = (repair?: { previousOutput: string; reason: string }): CanonicalRequest => {
    const request = buildDecisionRequest(body, model.id, repair);
    const supportsJsonObject = capabilitiesFor(primaryWireOf(model)).responseFormat.json_object === true;
    if (!supportsJsonObject || jsonModePreferenceByModel.get(model.id) === false) request.text = undefined;
    const preference = plannedEffort(model);
    if (preference !== 'omit') request.reasoning = { effort: preference };
    if (!maxTokensRejectedByModel.has(model.id)) {
      request.generation = { ...request.generation, maxOutputTokens: DECISION_MAX_TOKENS };
    }
    return request;
  };
  // ONE consuming admission gate and ONE breaker outcome for the logical
  // decision call: the conversion repair reuses the admitted credential (a
  // second admission could be refused by a HALF_OPEN probe quota the first
  // admission just consumed) and every wire call is one logical attempt. The
  // caller's admission observer fires once, right after the gate admits.
  if (signal?.aborted) throw new ClientAbortedError();
  const credentialPrefix = admitDecision(registry, model, onAdmitted, seed);
  let response: CanonicalResponse;
  let synth: SystemoneSynthesis;
  try {
    response = await executeDecision(registry, model, build(), credentialPrefix, signal, upstreamEventContext);
    synth = synthesizeSystemoneResponse(response, body, model.id);
    for (let attempt = 0; attempt < CONVERSION_REPAIR_ATTEMPTS && !synth.ok; attempt++) {
      if (signal?.aborted) break;
      const truncated = response.reason === 'length';
      response = await executeDecision(registry, model, build({
        previousOutput: canonicalOutputText(response),
        reason: truncated
          ? `${synth.reason} (the output was cut off at the token limit — keep it compact)`
          : synth.reason,
      }), credentialPrefix, signal, upstreamEventContext);
      synth = synthesizeSystemoneResponse(response, body, model.id);
    }
  } catch (err) {
    recordDecisionFailure(registry, model, err, signal, credentialPrefix);
    throw err;
  }
  registry.getCircuitBreakerManager().recordSuccessScoped(model.id, credentialPrefix, model.provider);
  if (!synth.ok) {
    const err: any = new Error(`System One conversion failed: the model output could not be converted (${synth.reason}).`);
    err.systemoneCode = 'conversion_failed';
    err.statusCode = 502;
    throw err;
  }
  return { response: synth.response, credentialKeyHashPrefix: credentialPrefix };
}

export interface SystemoneDecisionOptions {
  /**
   * Caller-side cancellation. The NATIVE path forwards it into the fetch
   * (real connection teardown). The CONVERTED path threads it into
   * `registry.execute`'s signal parameter (mid-flight upstream cancel) AND
   * uses it to suppress work we knowingly shouldn't START — above all the
   * repair retry, which would otherwise fire a second full chat call after
   * the caller gave up.
   */
  signal?: AbortSignal;
  /**
   * Upstream capture context for judge-call capture (routing judge): the caller
   * has already checked the requestCapture.enabled master and passes the
   * OUTER request's identity with purpose 'judge' — or
   * undefined, which keeps both paths silent exactly as before. The
   * /v1/systemone HTTP surface never passes it (its client side is gated by
   * the same master in the surface pipeline).
   */
  upstreamEventContext?: UpstreamEventContext;
  /**
   * Invoked once, right after the consuming admission gate admits the call,
   * with the credential that will serve it (undefined = chain-less baked key).
   * A caller that meters the request dispatch (the decision surface) charges
   * this subject — never a chain-head guess.
   */
  onAdmitted?: (keyHashPrefix: string | undefined) => void;
  /** Per-call credential spread seed; defaults to a fresh UUID so multi-credential chains spread evenly. */
  seed?: string;
}

/**
 * Run one System One request against the named model. The path is selected by
 * the model's RESOLVED wire, never by config: wire 'systemone' → native vendor
 * passthrough; every chat wire → protocol conversion. Callers own their own
 * error envelope: `conversion_failed` errors carry `statusCode: 502`.
 */
export async function runSystemoneDecision(
  registry: ProviderRegistry,
  body: SystemoneRequest,
  model: ModelRegistration,
  options?: SystemoneDecisionOptions
): Promise<SystemoneDecision> {
  if (options?.signal?.aborted) throw new ClientAbortedError();
  if (primaryWireOf(model) === 'systemone') {
    // Unified admission: central credential selection + ONE consuming breaker
    // gate, then ONE success/failure accounting record for the logical call.
    const admitted = registry.admitExecution(model, options?.seed ?? randomUUID());
    const credentialPrefix = admitted.keyHashPrefix;
    options?.onAdmitted?.(credentialPrefix);
    try {
      const response = await nativeSystemoneDecision(
        registry,
        body,
        model,
        options?.upstreamEventContext,
        options?.signal,
        admitted.credential
      );
      registry
        .getCircuitBreakerManager()
        .recordSuccessScoped(model.id, credentialPrefix, model.provider);
      return { response, upstreamKind: 'native', credentialKeyHashPrefix: credentialPrefix };
    } catch (err: any) {
      const breakerExempt =
        err !== null && typeof err === 'object' && 'breakerExempt' in err && err.breakerExempt === true;
      if (!options?.signal?.aborted && !breakerExempt) {
        if (
          credentialPrefix &&
          err !== null &&
          typeof err === 'object' &&
          !('usedCredentialKeyHashPrefix' in err && err.usedCredentialKeyHashPrefix !== undefined)
        ) {
          err.usedCredentialKeyHashPrefix = credentialPrefix;
        }
        const diagnosis = ErrorClassifier.classify(err, model.id, model.provider);
        registry
          .getCircuitBreakerManager()
          .recordFailureScoped(
            model.id,
            diagnosis,
            model.provider,
            credentialPrefix,
            registry.getCredentialChain(model.provider)?.map((c) => c.keyHashPrefix)
          );
      }
      throw err;
    }
  }
  const converted = await convertViaChatModel(
    registry,
    body,
    model,
    options?.signal,
    options?.upstreamEventContext,
    options?.onAdmitted,
    options?.seed
  );
  return {
    response: converted.response,
    upstreamKind: 'converted',
    credentialKeyHashPrefix: converted.credentialKeyHashPrefix,
  };
}

export interface ChatJsonDecision<T> {
  value: T;
  usage: { input_tokens: number; output_tokens: number };
  upstreamKind: 'converted';
  /** The credential the admission gate admitted for the call (undefined = chain-less). */
  credentialKeyHashPrefix?: string;
}

/** Result of `ChatJsonDecision`'s caller-supplied output parser. */
export type ChatJsonParseResult<T> = { ok: true; value: T } | { ok: false; reason: string };

export interface ChatJsonDecisionOptions {
  /** Caller-side cancellation; suppresses the repair retry once given up. */
  signal?: AbortSignal;
  upstreamEventContext?: UpstreamEventContext;
}

/**
 * Run one chat-wire decision that must answer a JSON document, reusing the
 * same learned pins (effort, max_tokens, JSON mode) and single repair as the
 * System One conversion path. `parse` owns the shape check; its reason is fed
 * back to the model on the one repair attempt.
 *
 * Native System One deciders are not supported here: the caller needs a
 * plain chat contract, not the vendor's answers/criteria shape.
 */
export async function runChatJsonDecision<T>(
  registry: ProviderRegistry,
  model: ModelRegistration,
  system: string,
  user: string,
  parse: (text: string) => ChatJsonParseResult<T>,
  options?: ChatJsonDecisionOptions,
): Promise<ChatJsonDecision<T>> {
  const build = (repair?: { previousOutput: string; reason: string }): CanonicalRequest => {
    const input: InputItem[] = [
      { type: 'message', role: 'system', content: [{ type: 'text', text: system }] },
      { type: 'message', role: 'user', content: [{ type: 'text', text: user }] },
    ];
    if (repair) {
      input.push({ type: 'message', role: 'assistant', content: [{ type: 'text', text: repair.previousOutput.slice(0, 4000) || '(empty output)' }] });
      input.push({
        type: 'message', role: 'user', content: [{
          type: 'text',
          text: `Your previous output could not be used: ${repair.reason}. Reply again with ONLY the corrected JSON object following the required shape.`,
        }],
      });
    }
    const request: CanonicalRequest = {
      model: model.id,
      input,
      stream: false,
      generation: { temperature: 0 },
      text: { format: { type: 'json_object' } },
    };
    const supportsJsonObject = capabilitiesFor(primaryWireOf(model)).responseFormat.json_object === true;
    if (!supportsJsonObject || jsonModePreferenceByModel.get(model.id) === false) request.text = undefined;
    const preference = plannedEffort(model);
    if (preference !== 'omit') request.reasoning = { effort: preference };
    if (!maxTokensRejectedByModel.has(model.id)) {
      request.generation = { ...request.generation, maxOutputTokens: DECISION_MAX_TOKENS };
    }
    return request;
  };
  // ONE consuming admission gate and ONE breaker outcome for the logical
  // decision call, same contract as convertViaChatModel: the repair reuses the
  // admitted credential instead of consuming a second breaker gate.
  if (options?.signal?.aborted) throw new ClientAbortedError();
  const credentialPrefix = admitDecision(registry, model);
  let response: CanonicalResponse;
  let parsed: ChatJsonParseResult<T>;
  try {
    response = await executeDecision(registry, model, build(), credentialPrefix, options?.signal, options?.upstreamEventContext);
    parsed = parse(canonicalOutputText(response));
    for (let attempt = 0; attempt < CONVERSION_REPAIR_ATTEMPTS && !parsed.ok; attempt++) {
      if (options?.signal?.aborted) break;
      const truncated = response.reason === 'length';
      response = await executeDecision(registry, model, build({
        previousOutput: canonicalOutputText(response),
        reason: truncated
          ? `${parsed.reason} (the output was cut off at the token limit — keep it compact)`
          : parsed.reason,
      }), credentialPrefix, options?.signal, options?.upstreamEventContext);
      parsed = parse(canonicalOutputText(response));
    }
  } catch (err) {
    recordDecisionFailure(registry, model, err, options?.signal, credentialPrefix);
    throw err;
  }
  registry.getCircuitBreakerManager().recordSuccessScoped(model.id, credentialPrefix, model.provider);
  if (!parsed.ok) {
    const err: any = new Error(`Decision output could not be used (${parsed.reason}).`);
    err.statusCode = 502;
    throw err;
  }
  return {
    value: parsed.value,
    usage: {
      input_tokens: response.usage?.inputTokens ?? 0,
      output_tokens: response.usage?.outputTokens ?? 0,
    },
    upstreamKind: 'converted',
    credentialKeyHashPrefix: credentialPrefix,
  };
}
