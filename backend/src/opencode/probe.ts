/**
 * One-shot upstream probe behind the console "Test" buttons.
 *
 * Speaks the wire shapes users actually configure in their provider defs:
 *   - openai-chat        → POST {base}/chat/completions       (default / OpenAI-compatible gateways)
 *   - anthropic-messages → POST {base}/messages               (x-api-key)
 *   - google-gemini      → POST {base}/models/{model}:generateContent
 *   - openai-responses   → POST {base}/responses
 *   - systemone          → POST {base}/systemone              (TypeSafe decision wire)
 *
 * A probe sends a tiny "ping" completion (16 output tokens) and reports latency.
 * Real cost is a fraction of a cent; the value is catching dead keys / wrong
 * baseURLs / wrong model ids before the first genuine request fails.
 *
 * Outbound traffic honors the gateway proxy policy (proxiedFetch), so probing
 * a geo-restricted upstream works identically to routed inference — and the
 * result REPORTS which egress it took (`egress` / `egressProxy`), because the
 * include/exclude page cannot otherwise tell the operator whether their split
 * reached this provider at all.
 */

import { proxiedFetch, resolveEgress } from '../utils/proxy.js';
import { wireFor, unroutableInfo, anthropicMessagesUrl, type WireKind } from '../providers/wire.js';
import { redactBodySecrets } from './credentials/opencode-v2-store.js';
import { redactUpstreamBody } from '../observability/upstream-body-redaction.js';
import { setHeaderCaseInsensitive } from '../providers/executors/http-json.js';
import { usesMaxCompletionTokensParam } from '../providers/executors/openai-chat.js';
import { getModelServicePlugin } from '../plugins/host.js';
import { canonicalProtocol } from '../providers/protocol.js';
import { loadConfig } from '../config/index.js';
import { assertAllowedUpstream, UpstreamUrlError } from '../utils/upstream-url-guard.js';

/** The probe speaks the same wire vocabulary as dispatch — no second enum, so
 *  a model can never be probed on one wire and routed on another. */
export type ProbeKind = WireKind;
/** Wires the core probes natively with the HTTP logic below; any other kind is plugin-delegated. */
const BUILTIN_PROBE_KINDS: Partial<Record<WireKind, true>> = {
  'openai-chat': true,
  'anthropic-messages': true,
  'google-gemini': true,
  'openai-responses': true,
  systemone: true,
};

/** Machine codes of the status/body-derived CLASSIFICATION — short category
 * labels only (i18n contract). Product rule 2026-10-14: classify, never
 * speculate or instruct. The old hints failed by guessing causes ("/v1 suffix
 * missing") and giving advice ("check the API Key") that was wrong often
 * enough to mislead; the upstream's echoed body carries the real story. */
export type ProbeHintCode =
  | 'regionBlocked'
  | 'authFailed'
  | 'protocolMismatch'
  | 'urlModelMismatch'
  | 'rateLimited'
  | 'upstreamError'
  /** 404 with a provider-shaped JSON body: the API answered, rejected at business level. */
  | 'businessRejected'
  /** 404 with a gateway-shaped body (HTML/empty): the mount itself is absent. */
  | 'endpointNotFound'
  /** Nothing was dialed: `proxy.includes` demanded the proxy for this provider and
   *  the machine has no usable endpoint, so the provider axle REFUSED rather than
   *  leaking a direct dial. The fix lives on the proxy page, not the provider. */
  | 'egressRefused';
export type ProbeTransportCode = 'timeout' | 'unreachable';

export interface ProbeOptions {
  baseURL: string;
  /** api key or OAuth access token — sent as the upstream auth credential. */
  apiKey: string;
  model: string;
  /** Provider id — only used for outbound proxy includes/excludes matching. */
  provider?: string;
  kind?: ProbeKind;
  /** Provider-configured extra headers (defs-file options.headers). */
  headers?: Record<string, string>;
  /** Model capabilities the caller already knows (from its def/catalog). A
   *  vendor plugin probe builds a REAL request, so a flag it must guess is a
   *  model it can mis-test — forwarded verbatim to `PluginProbeOptions`. */
  capabilities?: { reasoning?: boolean; vision?: boolean };
  timeoutMs?: number;
}

export interface ProbeResult {
  ok: boolean;
  kind: ProbeKind;
  model?: string;
  latencyMs?: number;
  authHint?: boolean;
  /** Failure is scoped to the PROBED MODEL, not the connection: the upstream
   * API answered but rejected this one model (structured 404 like Ark's
   * ModelNotOpen/UnsupportedModel, 400 protocol mismatch, 400 url↔model
   * mismatch). Key + mount are proven alive, so a provider-level test may
   * rotate to the next candidate model. */
  modelScoped?: boolean;
  /** --- machine fields of a failed probe (the console composes the display) --- */
  /** Upstream HTTP status, present iff the request reached an HTTP server. */
  httpStatus?: number;
  /** Category classification of the failure (see ProbeHintCode) — a label,
   * not a sentence; the echoed upstream body stays the detail. */
  hintCode?: ProbeHintCode;
  /** Transport-level failure (fetch threw before/without an HTTP response). */
  transportCode?: ProbeTransportCode;
  transportUrl?: string;
  /** Raw fetch-cause detail (English technical string, passed through verbatim). */
  transportCause?: string;
  timeoutMs?: number;
  /** Wire cannot be spoken by the gateway at all (kind === 'unroutable'). */
  unroutableCode?: 'unknownPackage' | 'dedicatedTransport';
  unroutableNpm?: string;
  /** Redacted, whitespace-flattened, 600-char-capped upstream error body.
   * Security P3-5: redaction happens BEFORE truncation (upstreams echo the
   * submitted key; slicing first could re-expose chars at the boundary). */
  upstreamBody?: string;
  /**
   * Where the probe's bytes actually left (ADR-0018 / ADR-0022 vocabulary).
   * `direct` = straight out of the machine, `proxy` = through the operator's
   * outbound proxy at `egressProxy` (redacted origin).
   *
   * WHO reports it follows who DIALS. A core wire is stamped here. An
   * in-process plugin wire reports it from `host.egressProxyFor` (the same
   * resolver its `host.fetch` dial runs), because the core never sees that hop.
   * Only a plugin whose child process owns the socket leaves both unset — the
   * core did not make that dial and must not claim a direction for it. UNKNOWN
   * is never read as direct.
   *
   * This is the console's answer to "did my proxy split actually apply", which
   * the include/exclude page cannot answer on its own.
   */
  egress?: 'direct' | 'proxy';
  /** Redacted `scheme://host:port` of the outbound proxy; only with `egress: 'proxy'`. */
  egressProxy?: string;
  /**
   * The operator DEMANDED the proxy for this caller (`proxy.includes` matched) but
   * there was no usable endpoint, so the dial was REFUSED before any socket
   * existed. `egress` is absent on a refusal — nothing was dialed — while this flag
   * says what was ASKED for. A refusal is a gateway-config verdict, not a direct
   * dial and not an unreachable host.
   */
  wantsProxy?: boolean;
}

const DEFAULT_TIMEOUT_MS = 20_000;

/**
 * Wire decision for probes — DELEGATES to the shared `wireFor()` — 
 * the console probe and the execution dispatcher use the identical npm→wire
 * function, so a model can never be tested on one wire and routed on another.
 */
export function probeKindFor(api?: string, npm?: string): ProbeKind {
  return wireFor(npm, api);
}


/**
 * Detect a provider-shaped JSON error body — `{"error":{...}}` (OpenAI / Ark),
 * `{"type":"error",...}` (Anthropic), or top-level `code`+`message`. A structured
 * body proves the API endpoint itself ANSWERED: a genuinely wrong URL yields an
 * HTML/empty gateway 404, never provider-format JSON. 404s with such a body are
 * business-level failures (model not opened / not in the plan / bad model id —
 * Ark reports all three as 404), so they must not read as "baseURL is wrong".
 */
export function structuredApiError(body: string): { code?: string } | null {
  const t = body.trim();
  if (!t.startsWith('{')) return null;
  let j: any;
  try {
    j = JSON.parse(t);
  } catch {
    return null;
  }
  if (!j || typeof j !== 'object') return null;
  const hasShape = j.error !== undefined || j.type === 'error' || (j.code !== undefined && j.message !== undefined);
  if (!hasShape) return null;
  const e = j.error && typeof j.error === 'object' ? j.error : j;
  const code = e.code ?? j.code;
  return { code: code !== undefined ? String(code) : undefined };
}

function hintForStatus(status: number, body = ''): { authHint?: boolean; hintCode?: ProbeHintCode } {
  // Google spells an egress-region refusal as a 400 FAILED_PRECONDITION
  // ("User location is not supported for the API use."), a wording the
  // OpenAI/Anthropic-style region markers below never match.
  if (/unsupported_country_region|Country, region, or territory|User location is not supported|location is not supported for the API/i.test(body))
    return { hintCode: 'regionBlocked' };
  if (status === 401 || status === 403) return { authHint: true, hintCode: 'authFailed' };
  if (status === 400 && /ModelProtocolUnsupported|does not support this protocol/i.test(body))
    return { hintCode: 'protocolMismatch' };
  // DashScope-family gateways report a model↔endpoint mismatch as a *URL*
  // error — classify it so it does not read as "baseURL broken".
  if (status === 400 && /url error, please check url/i.test(body)) return { hintCode: 'urlModelMismatch' };
  if (status === 404) return { hintCode: structuredApiError(body) ? 'businessRejected' : 'endpointNotFound' };
  if (status === 429) return { hintCode: 'rateLimited' };
  if (status >= 500) return { hintCode: 'upstreamError' };
  return {};
}

export async function probeProvider(opts: ProbeOptions): Promise<ProbeResult> {
  // Callers may carry a legacy short wire spelling; normalize so a stored def
  // probed on the old name still reaches the same native HTTP branch.
  const kind = canonicalProtocol(opts.kind ?? 'openai-chat');
  if (kind === 'unroutable') {
    // never fire a guessed wire at a package we cannot speak.
    const info = unroutableInfo();
    return { ok: false, kind, model: opts.model, unroutableCode: info.code, unroutableNpm: info.npm };
  }
  // Vendor plugin wires (e.g. the qoder gRPC transport): the provider base
  // answers HTTP, never the chat wire, so the generic HTTP probe below cannot
  // speak for them — connectivity = credential handshake + one minimal call,
  // implemented by the model-service plugin. Built-in wires have no plugin
  // and fall through to the wire-specific HTTP logic.
  const plugin = getModelServicePlugin(kind);
  // A plugin probe runs ITS OWN transport: the core never touches the socket,
  // so the core cannot stamp the egress. The PLUGIN must report it, from
  // `host.egressProxyFor` — the same resolver its `host.fetch` dial uses — and
  // an in-process wire always can. A plugin whose child process owns the socket
  // leaves both fields unset (UNKNOWN), never a guessed `direct`.
  if (plugin?.probe) return { ...(await plugin.probe(opts)), kind };
  if (!BUILTIN_PROBE_KINDS[kind]) {
    // a vendor plugin wire with no plugin present: falling through would fire
    // a guessed HTTP wire at a gateway that never speaks it — fail honestly.
    return { ok: false, kind, model: opts.model, upstreamBody: `the ${kind} plugin is not installed (console /plugins)` };
  }
  try {
    assertAllowedUpstream(opts.baseURL, loadConfig().port);
  } catch (err) {
    const msg = err instanceof UpstreamUrlError ? err.message : String(err);
    return { ok: false, kind, model: opts.model, upstreamBody: msg, transportCode: 'unreachable' };
  }
  const base = opts.baseURL.replace(/\/+$/, '');
  let url: string;
  const headers: Record<string, string> = {
    'content-type': 'application/json',
  };

  if (kind === 'anthropic-messages') {
    url = anthropicMessagesUrl(base); // tolerates both /v1-suffixed and bare bases
    headers['anthropic-version'] = '2023-06-01';
    // P2-review cleanup: the retired `oauth` flag's Bearer branch was dead —
    // no caller ever passed it (the console test route only probes api-key
    // credentials; OAuth rows are excluded before this point).
    headers['x-api-key'] = opts.apiKey;
  } else if (kind === 'google-gemini') {
    url = `${base}/models/${encodeURIComponent(opts.model)}:generateContent`;
    headers['x-goog-api-key'] = opts.apiKey;
  } else if (kind === 'openai-responses') {
    // OpenAI Responses API wire (@ai-sdk/openai) — input, not messages.
    url = `${base}/responses`;
    headers['authorization'] = `Bearer ${opts.apiKey}`;
  } else if (kind === 'systemone') {
    // TypeSafe decision wire (@ai-sdk/typesafe-ai): one minimal noul question.
    url = `${base}/systemone`;
    headers['authorization'] = `Bearer ${opts.apiKey}`;
  } else {
    url = `${base}/chat/completions`;
    headers['authorization'] = `Bearer ${opts.apiKey}`;
  }
  // User-configured headers win — same precedence as the gateway executor.
  for (const [k, v] of Object.entries(opts.headers || {})) {
    setHeaderCaseInsensitive(headers, k, v);
  }

  const body =
    kind === 'anthropic-messages'
      ? { model: opts.model, max_tokens: 16, messages: [{ role: 'user', content: 'ping' }] }
      : kind === 'google-gemini'
        ? { contents: [{ parts: [{ text: 'ping' }] }], generationConfig: { maxOutputTokens: 16 } }
        : kind === 'openai-responses'
          ? { model: opts.model, input: 'ping', stream: false }
          : kind === 'systemone'
            ? { model: opts.model, state: 'ping', questions: { probe: { type: 'noul', instructions: 'ping' } } }
            : {
                model: opts.model,
                ...(usesMaxCompletionTokensParam(opts.model) ? { max_completion_tokens: 16 } : { max_tokens: 16 }),
                stream: false,
                messages: [{ role: 'user', content: 'ping' }],
              };

  const started = Date.now();
  // Resolve the egress ONCE and reuse it for the dial: the operator's question is
  // "did my include/exclude split apply to THIS provider/model", and the probe is
  // the only place that can answer before a real request burns a turn. Same
  // resolver the executors dial with, so the answer cannot drift — and the
  // verdict's `origin` is already redacted, so no credential can ride a report.
  //
  // No plugin claim rides in here on purpose: every plugin wire answered above
  // (its own `probe()`, which reads `host.egressProxyFor` and therefore already
  // carries the operator's switch), and a built-in wire has no plugin whose
  // switch could apply. Adding one would be a second voice with nothing to say.
  const verdict = resolveEgress(url, { provider: opts.provider, model: opts.model });
  const egress: 'direct' | 'proxy' = verdict.mode;
  const egressProxy = verdict.mode === 'proxy' ? verdict.origin : undefined;
  // A demanded proxy that cannot be dialed is a REFUSAL, not a direct dial: the
  // verdict says `direct` because no egress was taken, so the intent flag is the
  // only honest thing to report alongside it.
  const wantsProxy = verdict.mode === 'direct' && verdict.wantsProxy === true;
  try {
    // proxiedFetch resolves the proxy itself from these same arguments — the
    // pre-resolved `verdict` above is only for the REPORT, never a second gate.
    const res = await proxiedFetch(
      url,
      {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        // Manual redirects: a 302 to metadata/link-local must not inherit the
        // Authorization header the probe attached to the first hop.
        redirect: 'manual',
        signal: AbortSignal.timeout(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS),
      },
      { provider: opts.provider, model: opts.model }
    );
    if (res.status >= 300 && res.status < 400) {
      return {
        ok: false,
        kind,
        model: opts.model,
        latencyMs: Date.now() - started,
        upstreamBody: `Upstream redirected (${res.status}); credentialed probes do not follow redirects.`,
        transportCode: 'unreachable',
        transportUrl: url,
        egress,
        ...(egressProxy ? { egressProxy } : {}),
      };
    }
    const latencyMs = Date.now() - started;
    if (!res.ok) {
      const raw = await res.text().catch(() => '');
      // Security P3-5: upstreams ECHO the request (validation-error bodies
      // repeating the offending value). Redact the submitted apiKey BEFORE
      // truncation — the error string flows into the console response and
      // logs; truncating first could re-expose key chars at the boundary.
      // 600 chars: enough for a full provider business-error (Ark's
      // ModelNotOpen sentence + request id) — the console surfaces this on
      // demand (failure InfoTip), so the cap is the user-visible truth.
      const text = redactUpstreamBody(
        redactBodySecrets(raw.replace(/\s+/g, ' '), { key: opts.apiKey }),
        { apiKey: opts.apiKey, headers, maxChars: 600, collapseWhitespace: true },
      );
      const { authHint, hintCode } = hintForStatus(res.status, raw);
      const modelScoped =
        (res.status === 404 && !!structuredApiError(raw)) ||
        (res.status === 400 &&
          (/ModelProtocolUnsupported|does not support this protocol/i.test(raw) ||
            /url error, please check url/i.test(raw)));
      return {
        ok: false,
        kind,
        model: opts.model,
        latencyMs,
        authHint,
        modelScoped,
        httpStatus: res.status,
        hintCode,
        upstreamBody: text || undefined,
        egress,
        ...(egressProxy ? { egressProxy } : {}),
      };
    }
    return { ok: true, kind, model: opts.model, latencyMs, egress, ...(egressProxy ? { egressProxy } : {}) };
  } catch (err: any) {
    const latencyMs = Date.now() - started;
    const aborted = err?.name === 'AbortError' || err?.name === 'TimeoutError';
    const cause = err?.cause?.code || err?.cause?.message || err?.message;
    // The provider axle REFUSES rather than dialing direct when the operator's
    // include matched but no endpoint is usable (utils/proxy.ts). That is a
    // CONFIG verdict, not an unreachable host: reporting `unreachable` would send
    // the operator to check DNS/firewall while the fix is on the proxy page.
    const egressRefused = err?.code === 'outbound_egress_refused';
    return {
      ok: false,
      kind,
      model: opts.model,
      latencyMs,
      transportCode: aborted ? 'timeout' : 'unreachable',
      transportUrl: url,
      transportCause: cause ? String(cause) : undefined,
      timeoutMs: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      // A refused dial took NO egress. Reporting `direct` here would be a lie the
      // console renders as "this provider goes direct" — the exact defect the
      // intent flag exists to prevent, so the egress stays UNKNOWN on a refusal.
      ...(egressRefused ? {} : { egress }),
      ...(egressProxy ? { egressProxy } : {}),
      ...(wantsProxy ? { wantsProxy: true } : {}),
      ...(egressRefused
        ? { hintCode: 'egressRefused' as const, upstreamBody: String(err?.message ?? '') }
        : {}),
    };
  }
}
