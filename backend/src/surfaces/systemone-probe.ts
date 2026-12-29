import { defaultGatewayPort } from '../cli/clients/base.js';
import { loadConfig } from '../config/index.js';
import { SYSTEMONE_PROBE_GRACE_MS } from '../config/defaults.js';
import { systemoneChainBudgetMs } from './decision-pipeline.js';
import type { SystemoneResponse } from '../protocols/systemone/types.js';
import { firstEnabledKey } from '../translation/index.js';

/**
 * System One default-model probe — the power behind the console's System One "test" button.
 *
 * The probe fires the REAL `/v1/systemone` fallback path over a one-question `noul` payload. The
 * surface's own admission gates deliver the verdicts verbatim (unset config → 400 model_required,
 * unknown id → 404 model_not_found, a chain out of candidates or budget → 503 no_healthy_model
 * naming the tried chain). A probe is a REAL surface request — the capture ledger records it like
 * any client request when requestCapture is on, and a chain spends one upstream call per candidate
 * it walks. An explicit click is the explicit consent to both.
 *
 * The pick may name a combo or a tier alias, which the surface resolves into an ordered candidate
 * chain (ADR-0008 §7): `model` therefore reports who ANSWERED, not necessarily the first name the
 * setting expands to, and the probe's own deadline is that chain's budget plus a loopback grace —
 * never a shorter number it invented, which would report a timeout the gateway never reached.
 *
 * `overrideModel` carries the PICKER'S PENDING value so the operator tests BEFORE saving: given →
 * the request rides `model: <pending>` (the same gate chain the fallback would meet after a save;
 * only the trivial config-read differs), and an empty string = "as if unset" → `not_configured`
 * without a call; omitted → the saved `systemone.defaultModel` via the omitted-model path.
 */

export interface SystemoneProbe {
  ok: boolean;
  /** The setting as read: `overrideModel` when given, else `systemone.defaultModel`. A combo or a
   *  tier alias is a legal value — it names a chain, and `model` says which candidate answered it. */
  configured: string;
  /** The registered model id the surface echoed back (the chain's answering candidate), when ok. */
  model?: string;
  latencyMs: number;
  code?: 'not_configured' | 'no_api_key' | 'upstream';
  error?: string;
}

/** One-question `noul` payload: the smallest legal decision request (answers are values, no prose). */
const PROBE_BODY = { state: 'probe', questions: { probe: { type: 'noul' } } };

/**
 * The probe's fetch deadline: the chain budget the surface is about to walk, plus the grace for the
 * loopback hop carrying its answer back. Derived, never declared — so a probe can no longer shadow
 * a chain that would still have answered with a timeout of its own (ADR-0008 §7).
 */
export function probeDeadlineMs(): number {
  return systemoneChainBudgetMs() + SYSTEMONE_PROBE_GRACE_MS;
}

export async function probeSystemoneDefault(overrideModel?: string): Promise<SystemoneProbe> {
  const configured =
    overrideModel !== undefined
      ? overrideModel.trim()
      : (loadConfig().systemone?.defaultModel || '').trim();
  const started = Date.now();
  if (!configured) {
    // Deterministic surface behavior (decision-pipeline rejects an omitted model with 400
    // model_required) — reporting it without a call is honest AND free.
    return {
      ok: false,
      configured: '',
      latencyMs: 0,
      code: 'not_configured',
      error: 'systemone.defaultModel is not configured — /v1/systemone requests without a model are rejected (400 model_required)',
    };
  }
  const key = firstEnabledKey();
  if (!key) {
    return { ok: false, configured, latencyMs: 0, code: 'no_api_key', error: 'no enabled gateway API key' };
  }

  // A pending selection rides as an explicit `model` — the surface resolves it through the same
  // gates the saved fallback would after a save. Only the no-override probe omits `model`.
  const body =
    overrideModel !== undefined ? { ...PROBE_BODY, model: configured } : PROBE_BODY;

  let response: Response;
  try {
    response = await fetch(`http://127.0.0.1:${defaultGatewayPort()}/v1/systemone`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(probeDeadlineMs()),
    });
  } catch (e) {
    return {
      ok: false,
      configured,
      latencyMs: Date.now() - started,
      code: 'upstream',
      error: e instanceof Error ? e.message : String(e),
    };
  }

  if (!response.ok) {
    // The surface's error body names the real cause (model_required / model_not_found /
    // no_healthy_model) — carry a short snippet instead of a bare status code.
    let detail = '';
    try {
      detail = (await response.text()).replace(/\s+/g, ' ').trim().slice(0, 200);
    } catch { /* body unreadable — the status code is the whole message */ }
    return {
      ok: false,
      configured,
      latencyMs: Date.now() - started,
      code: 'upstream',
      error: `gateway returned HTTP ${response.status}${detail ? ` — ${detail}` : ''}`,
    };
  }

  const payload = (await response.json().catch(() => null)) as SystemoneResponse | null;
  if (!payload || !payload.answers || typeof payload.model !== 'string') {
    return {
      ok: false,
      configured,
      latencyMs: Date.now() - started,
      code: 'upstream',
      error: 'malformed decision response from gateway',
    };
  }
  return { ok: true, configured, model: payload.model, latencyMs: Date.now() - started };
}
