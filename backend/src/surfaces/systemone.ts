import type { DecisionSurface } from './types.js';

/**
 * The System One decision surface (wire 'systemone'). Surface DATA only —
 * the execution order lives in decision-pipeline.ts, and the executor
 * (protocols/systemone/decide.ts) is shared with the Layer 2 decision layer.
 *
 * Stateless decision wire: the named model is the model served (tier aliases
 * resolve to the leading model of the access-filtered pool; bare 'auto'/omit falls
 * back to `systemone.defaultModel`). `capture: true` is the
 * protocol-level policy: the client side may enter the
 * http-exchange capture only when `requestCapture.enabled` (the single
 * master — default OFF, while capture is the privacy opt-in — the
 * decision payload is the client's internal state snapshot) is true,
 * and the pipeline emits only past every gate. A captured surface request
 * is FULL-CHAIN: the client exchange plus its upstream call (the native
 * passthrough or the synthesized conversion call, per the resolved wire)
 * via the ctx handed to the executor; a decision model call inside a routed chat turn is captured
 * under the same master (purpose 'l2-decision').
 */
export const systemoneSurface: DecisionSurface = {
  wire: 'systemone',
  exec: 'decision-pipeline',
  capture: true,
  routePath: '/v1/systemone',

  /**
   * Intentionally WIDER than routePath — by design. The MITM
   * ingress-proxy transport must also claim System One-shaped decision traffic:
   * TypeSafe Jev (api.typesafe.ai/v1/systemone) and the Alibaba Bailian
   * compatible-mode decision endpoint both terminate in `/systemone`, and
   * the gateway serves them over the intercepted transport. Detection is the
   * table-driven suffix match in table.ts, so this string is the ONLY place
   * the widening lives.
   */
  detectSuffix: '/systemone',

  /**
   * OpenAI-ish envelope, verbatim semantics from the retired
   * routes/systemone.ts: {error:{message,type,code}} with
   * type = api_error for 5xx, invalid_request_error otherwise. Key insertion
   * order is wire-byte significant.
   */
  errorBody: (status: number, message: string, code?: string): unknown => {
    const error: Record<string, string> = {
      message,
      type: status >= 500 ? 'api_error' : 'invalid_request_error',
    };
    if (code !== undefined) error.code = code;
    return { error };
  },
};
