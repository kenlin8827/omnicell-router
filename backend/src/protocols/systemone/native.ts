/**
 * Native System One decision passthrough — the vendor-side path of the
 * decision executor (ADR-0008 §7). Reached ONLY for models whose resolved
 * wire is 'systemone' (provider def npm '@ai-sdk/typesafe-ai' / opencode v2
 * segment 'typesafe'): the client's decision request is forwarded to the
 * vendor's decision endpoint VERBATIM (`POST {baseUrl}/systemone`, Bearer
 * auth from the provider's credential chain), with the model id rewritten to
 * the registration's upstreamModel. The response answers shape is passed
 * through as-is — unknown answer types (e.g. TypeSafe's `box`) are the
 * vendor's vocabulary, not the gateway's to second-guess.
 *
 * Vendor wire contract pinned by the @ai-sdk/typesafe-ai SDK (v3):
 * `languageModel` throws NoSuchModelError (decision-only provider); the
 * decision model posts `{model, state, questions}` with
 * `Authorization: Bearer TYPESAFE_AI_API_KEY`; usage rides
 * `input_tokens` / `output_tokens`.
 *
 * Capture/error discipline mirrors providers/executors/openai-chat.ts: request
 * event before fetch, paired response/failure event after the body arrives,
 * UpstreamError on a non-2xx head.
 */
import { ProviderRegistry } from '../../providers/registry.js';
import type { UpstreamEventContext } from '../../providers/base.js';
import { ModelRegistration } from '../../config/types.js';
import { UpstreamError } from '../../resilience/error-classifier.js';
import { parseRetryAfterSeconds } from '../../utils/retry-after.js';
import { redactUpstreamBody, DIAGNOSTIC_ERROR_BODY_MAX_CHARS } from '../../observability/upstream-body-redaction.js';
import { readBoundedBodyText, STREAM_CAPTURE_CAP } from '../../providers/executors/http-stream.js';
import { DEFAULT_MAX_BODY_BYTES } from '../../config/defaults.js';
import { proxiedFetch, resolveProxyUrl } from '../../utils/proxy.js';
import {
  emitUpstreamRequestOnce,
  emitUpstreamResponseOnce,
  emitUpstreamFailureOnce,
  withUpstreamFailureGuard,
} from '../../observability/upstream-events.js';
import { SystemoneRequest, SystemoneResponse } from './types.js';
import { DEFAULT_SYSTEMONE_NATIVE_TIMEOUT_MS } from '../../config/defaults.js';

export async function nativeSystemoneDecision(
  registry: ProviderRegistry,
  body: SystemoneRequest,
  model: ModelRegistration,
  upstreamEventContext?: UpstreamEventContext,
  signal?: AbortSignal
): Promise<SystemoneResponse> {
  const config = registry.getProviderConfig(model.provider);
  if (!config || !config.baseUrl) {
    const err: any = new Error(
      `Provider '${model.provider}' has no baseUrl for the native System One wire (model '${model.id}').`
    );
    err.systemoneCode = 'native_upstream_unconfigured';
    err.statusCode = 502;
    throw err;
  }
  const url = `${config.baseUrl.replace(/\/+$/, '')}/systemone`;
  // No explicit selector on the decision surface → the leading model, which IS
  // the boot-baked key (registry invariant) — the same default registry.execute
  // uses when no credential is passed.
  const credential = registry.getCredentialChain(model.provider)?.[0];
  const apiKey = credential?.key ?? config.apiKey;
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${apiKey}`,
    ...(config.headers ?? {}),
  };

  // Verbatim passthrough with the model id rewritten to the upstream id, minus
  // the gateway's own chain opt-in: `failover` decides what the GATEWAY dials
  // next, and replaying it to a vendor asks it to answer a wire it has not
  // implemented.
  const vendorBody: Record<string, unknown> = { ...body };
  delete vendorBody.failover;
  const payload: Record<string, unknown> = { ...vendorBody, model: model.upstreamModel };

  const exchangeId = emitUpstreamRequestOnce(upstreamEventContext, {
    url,
    method: 'POST',
    requestHeaders: headers,
    requestBody: JSON.stringify(payload),
    model: model.upstreamModel,
    proxy: resolveProxyUrl(url, { provider: config.name, model: model.id }),
  });

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), config.timeoutMs || DEFAULT_SYSTEMONE_NATIVE_TIMEOUT_MS);
  // Caller cancellation aborts the vendor call for real (transport-level), in
  // addition to the timeout above.
  const onAbort = () => controller.abort();
  signal?.addEventListener('abort', onAbort, { once: true });

  try {
    const res = await withUpstreamFailureGuard(
      upstreamEventContext,
      exchangeId,
      url,
      'POST',
      () => proxiedFetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: controller.signal,
      }, { provider: config.name, model: model.id }),
      model.upstreamModel
    );

    let rawBody: string;
    try {
      rawBody = await readBoundedBodyText(res, res.ok ? DEFAULT_MAX_BODY_BYTES : STREAM_CAPTURE_CAP);
    } catch (err: any) {
      emitUpstreamFailureOnce(upstreamEventContext, {
        model: model.upstreamModel,
        exchangeId,
        url,
        method: 'POST',
        status: res.status,
        statusText: res.statusText,
        error: `Response body read failed: ${err?.message ?? err}`,
      });
      throw err;
    }

    if (!res.ok) {
      // Same discipline as the provider executors: upstream 4xx/5xx bodies can
      // echo the Authorization header, and the diagnostic record keeps the
      // complete redacted body (bounded) rather than a 600-char summary.
      const safe = redactUpstreamBody(rawBody, { headers, maxChars: DIAGNOSTIC_ERROR_BODY_MAX_CHARS });
      emitUpstreamFailureOnce(upstreamEventContext, {
        model: model.upstreamModel,
        exchangeId,
        url,
        method: 'POST',
        status: res.status,
        statusText: res.statusText,
        responseHeaders: res.headers,
        responseBody: redactUpstreamBody(rawBody, { headers, maxChars: 0, collapseWhitespace: false }),
        error: `Upstream ${res.status}`,
      });
      throw new UpstreamError({
        message: `Upstream ${config.name} returned status ${res.status}: ${safe}`,
        status: res.status,
        errorBody: safe,
        provider: config.name,
        modelId: model.id,
        retryAfterSeconds: parseRetryAfterSeconds(res.headers.get('retry-after')),
      });
    }

    emitUpstreamResponseOnce(upstreamEventContext, {
      model: model.upstreamModel,
      exchangeId,
      url,
      method: 'POST',
      status: res.status,
      statusText: res.statusText,
      responseHeaders: res.headers,
      responseBody: rawBody,
    });

    let json: SystemoneResponse;
    try {
      json = JSON.parse(rawBody) as SystemoneResponse;
    } catch (err: any) {
      const e: any = new Error(
        `Native System One upstream returned a non-JSON body for model '${model.id}': ${err?.message ?? err}`
      );
      e.systemoneCode = 'native_upstream_invalid_body';
      e.statusCode = 502;
      throw e;
    }
    // Model echo: the vendor may omit or reformat the model field — the
    // surface contract answers with the REGISTERED id (same as conversion).
    if (typeof json.model !== 'string' || json.model.length === 0) json.model = model.id;
    return json;
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener('abort', onAbort);
  }
}
