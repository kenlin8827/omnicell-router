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

/**
 * Which protocols a baseURL SPEAKS, decided on the protocol's OWN dial endpoint
 * rather than on a model list.
 *
 * The list route is the wrong instrument: most relays and aggregators do not expose
 * `/models` at all (and those that do often hide it behind a plan), so a list probe
 * returns "nothing answered" on exactly the endpoints operators add here. Every core
 * wire has a distinct request mount instead — `/chat/completions`, `/responses`,
 * `/v1/messages`, `/models/{m}:generateContent`, `/systemone` — so probing those is
 * both more general and finer-grained: it separates chat from responses, which share
 * a list mount and a `{data:[…]}` shape.
 *
 * The ask is deliberately UNEXECUTABLE (a model id that cannot exist, no messages, no
 * input, no max_tokens), so detection costs zero tokens and cannot produce content.
 * A refusal is still evidence, but only when it is ATTRIBUTABLE: an auth middleware in
 * front of a router answers 401 for every path, so a verdict requires the answer to
 * arrive in that wire's own error family. One documented limit follows from the same
 * fact: `openai-chat` and `openai-responses` share the OpenAI family, so a relay that
 * answers a bogus `/responses` path with a family-shaped 400 is reported as present —
 * the post-save per-protocol Test is the tie-breaker.
 */
const PRESENCE_TIMEOUT_MS = 6000;

/** A model id that cannot exist. A host validating the model BEFORE the body answers
 *  "model not found" (Ark reports an unopened model as 404), which still proves the
 *  mount is live — so a 404 counts only when it names a model, never a route. */
const PRESENCE_PROBE_MODEL = 'ocr-presence-probe';

/** The error family each core wire answers in. */
function familyOfWire(kind: string): ProbeFamily {
  if (kind === 'anthropic-messages') return 'anthropic';
  if (kind === 'google-gemini') return 'google';
  // openai-chat, openai-responses and the TypeSafe decision wire all error OpenAI-style.
  return 'openai';
}

/** The model-level wording a live mount uses when the id (not the route) is the problem.
 *  Deliberately narrow: a catch-all JSON 404 handler says "Not Found", which must stay an
 *  `absent` verdict — "invalid request" was dropped for exactly that reason. */
const MODEL_LEVEL_RE = /\bmodel|\bno such\b|\bnot exist\b|\bunsupported\b/i;

/** A run that STARTS with `/` and continues with path characters — an echoed URL or
 *  route, not prose. See `withoutEchoedPaths`. */
const ECHOED_PATH_RE = /\/[A-Za-z0-9._~:%[\]-]+/g;

/**
 * Remove echoed request paths before asking whether a 404 body complains about the MODEL.
 *
 * A router names the ROUTE it could not match, so its body repeats the path it was given
 * (`Route GET:/v1/models/foo not found`, Fastify's `Cannot match /v1/models`), and the
 * mounted path prefix is part of that echo. For a provider served under a prefix that
 * contains the word — a gateway's own `/model-service/v1`, or the Gemini mount, whose path
 * IS `/models/{id}:generateContent` — every unmounted route therefore quotes `model` and
 * `MODEL_LEVEL_RE` alone would credit it as a live mount. Stripping the slashed runs leaves
 * a genuine complaint intact ("The model `x` does not exist", "model not found: /v1/models/x"):
 * only the word as PROSE counts as evidence, never the word as address.
 */
const withoutEchoedPaths = (text: string): string => text.replace(ECHOED_PATH_RE, ' ');

/** Envelope names, so a refusal can be attributed to a family. */
type ProbeFamily = 'anthropic' | 'openai' | 'google';

/** One unchecked read of a parsed JSON object (`typeof` probes the shape below). */
const jsonRecord = (value: unknown): Record<string, unknown> | undefined =>
  (typeof value === 'object' && value !== null ? value as Record<string, unknown> : undefined);

/**
 * The error envelope a host answered with. Anthropic wraps everything as
 * `{ type:'error', error:{…} }`; Google names the failure with an enum `status` /
 * numeric `code`; OpenAI keeps a string `code` + `type` and no top-level `type`.
 * `undefined` = not an error envelope at all (HTML, empty, a gateway `message`).
 */
function errorEnvelopeOf(body: string): ProbeFamily | undefined {
  const t = body.trim();
  if (!t.startsWith('{')) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(t);
  } catch {
    return undefined;
  }
  const root = jsonRecord(parsed);
  if (!root) return undefined;
  if (root.type === 'error') return 'anthropic';
  const err = jsonRecord(root.error);
  // A TOP-LEVEL `code` + `message` with no `error` object is the DashScope / compatible-mode
  // shape (measured: `401 {"code":401,"message":"Authorization header is required."}`), which
  // is OpenAI-family. Google answers INSIDE `error`, naming the failure with an enum `status`
  // (`UNAUTHENTICATED`, `INVALID_ARGUMENT`) or a `google.rpc` detail. Requiring that is what
  // stops an OpenAI-compatible relay from being credited with `google-gemini` — the numeric
  // `code` shortcut did exactly that, reporting gemini as the ONE live protocol of a host
  // that speaks none of it.
  if (!err) return typeof root.message === 'string' ? 'openai' : undefined;
  const status = typeof err.status === 'string' ? err.status : '';
  const details = Array.isArray(err.details) ? err.details : [];
  const googleType = details.some((d) => {
    const at = jsonRecord(d)?.['@type'];
    return typeof at === 'string' && at.includes('google.api');
  });
  if (/^[A-Z][A-Z0-9_]*$/.test(status) || googleType) return 'google';
  if (typeof err.message === 'string' || err.type !== undefined || typeof err.code !== 'undefined') return 'openai';
  return undefined;
}

/** The endpoint + carrier + body a wire's REAL dial uses, minus anything executable.
 *  Mirrors `probeProvider`'s construction on purpose: a probe that dials a different
 *  URL than the executor would report a protocol the def cannot actually speak. */
function presenceAsk(kind: string, base: string, key: string): { url: string; headers: Record<string, string>; body: string } {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (kind === 'anthropic-messages') {
    headers['anthropic-version'] = '2023-06-01';
    if (key) headers['x-api-key'] = key;
    return { url: anthropicMessagesUrl(base), headers, body: JSON.stringify({ model: PRESENCE_PROBE_MODEL }) };
  }
  if (kind === 'google-gemini') {
    // Gemini names the model in the PATH, so the mount itself is what is probed; an
    // unknown model answers 404 `NOT_FOUND` in Google's envelope, which is a live API.
    if (key) headers['x-goog-api-key'] = key;
    return {
      url: `${base}/models/${encodeURIComponent(PRESENCE_PROBE_MODEL)}:generateContent`,
      headers,
      body: JSON.stringify({ contents: [] }),
    };
  }
  if (key) headers.authorization = `Bearer ${key}`;
  if (kind === 'openai-responses') {
    return { url: `${base}/responses`, headers, body: JSON.stringify({ model: PRESENCE_PROBE_MODEL }) };
  }
  if (kind === 'systemone') {
    return { url: `${base}/systemone`, headers, body: JSON.stringify({ model: PRESENCE_PROBE_MODEL }) };
  }
  return { url: `${base}/chat/completions`, headers, body: JSON.stringify({ model: PRESENCE_PROBE_MODEL }) };
}

export interface ProtocolPresence {
  /** OCR protocol id (== wire id, ADR-0033). */
  protocol: string;
  /** `present` — the mount answered as its own protocol; `absent` — the mount is not
   *  there (route-level 404/405, a gateway-shaped refusal); `unknown` — no evidence
   *  either way (5xx, redirect, a foreign error shape, nothing dialed, or an answer the
   *  front wall gives every mount, which only names the family's primary wire). */
  verdict: 'present' | 'absent' | 'unknown';
  /** Envelope the host answered in, when it answered with one at all. */
  envelope?: ProbeFamily;
  /** Nothing was dialed: transport failure, timeout, or an egress the policy demanded
   *  but could not supply. Never read as `absent` — the URL was not asked. */
  transportCode?: ProbeTransportCode | 'egressRefused';
}

/** The wire a family-level answer credits when the mounts cannot be told apart. */
const PRIMARY_WIRE_OF_FAMILY: Record<ProbeFamily, string> = {
  openai: 'openai-chat',
  anthropic: 'anthropic-messages',
  google: 'google-gemini',
};

/**
 * Two hosts whose answers differ only by a request id gave the SAME answer, so volatile
 * hex runs and digits are folded out before they are compared.
 */
const answerKey = (status: number, text: string): string =>
  `${status}|${text.replace(/[0-9a-f]{12,}/gi, '#').replace(/\d+/g, '#').replace(/\s+/g, ' ').trim().slice(0, 400)}`;

interface PresenceAnswer {
  kind: WireKind;
  /** Absent when nothing was dialed (transport failure, timeout, refused egress). */
  status?: number;
  text: string;
  transportCode?: ProbeTransportCode | 'egressRefused';
  /** The answer arrived but its BODY did not (reset mid-body, a codec that failed, the
   *  timeout firing after headers). A status with no readable body is NOT evidence the
   *  mount is missing, so it can never carry the `absent` verdict. */
  bodyUnavailable?: boolean;
}

/**
 * Ask all five core wires' dial endpoints at an UNSAVED baseURL which of them the host
 * actually serves. Read-only and advisory: it writes nothing, spends no tokens, consults
 * no credential store (the only secret that can leave is the inline key typed beside the
 * URL, going to that URL), and dials through `proxiedFetch` so the operator's egress
 * policy applies exactly as it will to a real call. WITHOUT a key the answer is only
 * family-level evidence, because a gatekeeper mounted ahead of the router replies to every
 * path alike — so the create form withholds the probe until a key is entered, and re-runs
 * it whenever that field changes.
 */
export async function probeProtocolPresence(opts: {
  baseURL: string;
  apiKey?: string;
  headers?: Record<string, string>;
  /** Egress-policy label for an unsaved def. */
  provider?: string;
}): Promise<ProtocolPresence[]> {
  const base = opts.baseURL.replace(/\/+$/, '');
  const key = opts.apiKey ?? '';
  const wires = Object.keys(BUILTIN_PROBE_KINDS) as WireKind[];
  const answers = await Promise.all(
    wires.map(async (kind): Promise<PresenceAnswer> => {
      const { url, headers, body } = presenceAsk(kind, base, key);
      for (const [k, v] of Object.entries(opts.headers ?? {})) {
        if (typeof v === 'string') setHeaderCaseInsensitive(headers, k, v);
      }
      try {
        const res = await proxiedFetch(
          url,
          { method: 'POST', headers, body, redirect: 'manual', signal: AbortSignal.timeout(PRESENCE_TIMEOUT_MS) },
          { provider: opts.provider }
        );
        // A failed body read is its own outcome, never `text: ''`: an empty 404 body IS
        // a route-level answer, while an unreadable one says nothing about the mount.
        try {
          return { kind, status: res.status, text: await res.text() };
        } catch {
          // No transport code here: a status DID arrive, and the code is only read on the
          // never-dialed branch (`status == null`). The body-failure fact is what carries.
          return { kind, status: res.status, text: '', bodyUnavailable: true };
        }
      } catch (err) {
        const e = err as { name?: string; code?: string; message?: string };
        return {
          kind,
          text: '',
          transportCode: e?.code === 'outbound_egress_refused' ? 'egressRefused'
            : e?.name === 'TimeoutError' ? 'timeout'
            : 'unreachable',
        };
      }
    }),
  );
  // THE FRONT WALL. A gatekeeper that answers EVERY path the same way (an auth or a
  // model-validation handler mounted ahead of the router) says one thing: which family the
  // host errors in. It says nothing about which mounts it serves — so an answer shared by
  // three or more mounts credits that family's PRIMARY wire ONLY and leaves its siblings
  // `unknown`. Measured on an OpenAI compatible-mode relay: `/chat/completions`,
  // `/responses` and `/v1/messages` all answered ONE identical
  // `400 {"error":{"type":"invalid_request_error","message":"Invalid model request or
  // protocol"}}`, so "anything but 404 means supported" would have proposed three
  // protocols from a single catch-all, and `/systemone` plus the Gemini mount answered
  // `403 {"code":16,"msg":"<auth failed>",…}` with a per-request id.
  const tally = new Map<string, number>();
  for (const a of answers) {
    if (a.status == null) continue;
    const k = answerKey(a.status, a.text);
    tally.set(k, (tally.get(k) ?? 0) + 1);
  }
  return answers.map((a): ProtocolPresence => {
    if (a.status == null) {
      return { protocol: a.kind, verdict: 'unknown', transportCode: a.transportCode };
    }
    const status = a.status;
    const text = a.text;
    const envelope = errorEnvelopeOf(text);
    const family = familyOfWire(a.kind);
    const uniform = (tally.get(answerKey(status, text)) ?? 0) >= 3;
    // A shared answer still counts for the one wire that names the family.
    const ownEvidence = !uniform || PRIMARY_WIRE_OF_FAMILY[family] === a.kind;
    let verdict: ProtocolPresence['verdict'];
    if (status < 300) {
      verdict = ownEvidence ? 'present' : 'unknown';
    } else if (status === 404 || status === 405) {
      // A route-level answer. Live only when the mount complains about the MODEL — an
      // unopened plan or an unknown id, which Ark and DashScope both report as 404 —
      // and when the complaint is attributable to this family. OpenAI-compatible hosts
      // answer with top-level `code`+`message` bodies no envelope classifier can name,
      // so an unclassified structured body counts for that family only.
      const complainsAboutModel = structuredApiError(text) !== null && MODEL_LEVEL_RE.test(withoutEchoedPaths(text));
      const attributable = envelope === family || (family === 'openai' && envelope === undefined);
      // An unreadable body cannot prove the mount is missing. A bare route-level 404/405
      // always can, SHARED or not: an unopened path is exactly what a framework answers for
      // every mount it does not route, so `absent` is the evidence, not a wall.
      // A complaint that names the MODEL is different — only a handler that parsed the body
      // can produce it — so when the answer is SHARED it came from a gatekeeper mounted ahead
      // of the router, and it credits nothing but the family its envelope names (the wire that
      // owns that family, per `ownEvidence`). Siblings stay `unknown`, the same rule the
      // `<300` and 400-branch verdicts apply: the same wall answering 401 already reads
      // `unknown`, and a status code must not flip `absent` versus `unknown`.
      verdict = a.bodyUnavailable
        ? 'unknown'
        : !complainsAboutModel
          ? 'absent'
          : attributable && ownEvidence
            ? 'present'
            : uniform
              ? 'unknown'
              : 'absent';
    } else if (status >= 500 || (status >= 300 && status < 400)) {
      verdict = 'unknown';
    } else {
      // 400/401/403/409/413/415/422/429: a handler refused the ask. Attributable only
      // when the refusal carries this family's envelope AND is this mount's own answer.
      verdict = envelope === family && ownEvidence ? 'present' : 'unknown';
    }
    return { protocol: a.kind, verdict, ...(envelope ? { envelope } : {}) };
  });
}

/**
 * The console contract: one verdict per protocol, keyed by the canonical OCR protocol
 * id (== wire id, ADR-0033 — never a short `responses` / `anthropic` alias, which would
 * be a second vocabulary). A boolean cannot carry the difference between "the host said
 * no" and "the host never answered", and the UI must not render the second as the first.
 */
export type ProtocolVerdict = ProtocolPresence['verdict'];
export type ProtocolPresenceMap = Record<string, ProtocolVerdict>;

/** Collapse the per-wire probes into the map the console consumes. */
export function protocolPresenceMap(presences: readonly ProtocolPresence[]): ProtocolPresenceMap {
  const map: ProtocolPresenceMap = {};
  for (const p of presences) map[p.protocol] = p.verdict;
  return map;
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
