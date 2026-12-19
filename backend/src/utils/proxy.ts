import { ProxyConfig } from '../config/types.js';
import { applyOutboundIdentity } from './client-identity.js';
import { globMatch } from './glob.js';
import { nodeProxiedFetch } from './proxy-node.js';
import { mihomoMixedProxyEndpoint } from '../egress-proxy/mihomo-auth.js';
import { ingressUdpProxyEndpointFrom } from './proxy-endpoint.js';
import {
  activeTunDirectProxyUrl,
  resolveTunProxyEndpoint,
  tunCaptureRequiresDirectBypass,
  TUN_DIRECT_UNAVAILABLE_MESSAGE,
  TUN_UPSTREAM_UNAVAILABLE_MESSAGE,
} from '../ingress-proxy/global-tun.js';

/**
 * Outbound proxy resolution for upstream HTTP calls.
 *
 * Config comes from config.yaml `proxy:` (snapshot via initProxyConfig at gateway
 * startup — config has no hot reload). Resolution order for a target URL:
 *   1. Loopback targets (localhost / 127.0.0.1 / ::1) are NEVER proxied, so local
 *      services (OpenCode, Ollama) keep working even with a global proxy set.
 *   2. excludes — a matching provider/model forces direct.
 *   3. includes — the ALLOWLIST: only a matching provider/model is proxied. An
 *      empty (or absent) list proxies NOTHING — no rule configured means no
 *      outbound proxy (ADR-0022 amendment 2026-12).
 *   4. direct — and the verdict says WHY (`EgressDirectReason`), so a caller can
 *      report an honest egress instead of guessing from an absence. Bun fetch still
 *      honors HTTP_PROXY/HTTPS_PROXY/NO_PROXY on a direct dial.
 *
 * List patterns match BOTH the composite `provider/modelId` and the bare model id,
 * so one syntax covers both levels: `providerName/asterisk` (slash-star) selects
 * every model of a provider; a leading star-slash prefix scopes a model pattern
 * to any provider; a bare `claude-*` matches the model id (no wildcard = substring). Calls without a match target (catalog/logo sync) are
 * unlisted: a call with no match target is never proxied, because the empty
 * includes list is direct.
 *
 * Before any of that, a caller may pass a {@link PluginEgressMode} — the operator's
 * plugin-level switch, folded by the host SDK — which this resolver applies as a
 * single decision. Omitting it (`'inherit'`) leaves the provider/model split in
 * charge, which is the default for every core dial.
 *
 * proxiedFetch passes the resolved proxy via Bun's fetch `proxy` option
 * (verified on bun 1.3.14) for HTTP(S) proxies. Node's fetch ignores that
 * option, and Bun's native `proxy` option does not cover SOCKS5, so both
 * runtimes open a SOCKS5 endpoint through utils/proxy-node.ts (SOCKS5
 * CONNECT then HTTP/1.1 on the tunnel). In `mihomo` mode the endpoint is the
 * local mixed-port; loopback targets, including the controller, stay direct.
 */

let activeConfig: ProxyConfig | undefined;

/** Snapshot the proxy config (call once at startup, after loadConfig). */
export function initProxyConfig(config: ProxyConfig | undefined): void {
  activeConfig = config;
}

/** True for loopback hosts — local services are never routed through a proxy. */
export function isLoopbackUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return (
      host === 'localhost' ||
      host.endsWith('.localhost') ||
      host === '::1' ||
      host === '[::1]' ||
      /^127\.\d+\.\d+\.\d+$/.test(host) ||
      host === '0.0.0.0'
    );
  } catch {
    return false;
  }
}

export interface ProxyEnvAdvisory {
  /** The variable that was found set (`HTTP_PROXY` / `HTTPS_PROXY`). */
  variable: string;
  /** Its value — safe to log: it is the operator's own configured endpoint. */
  value: string;
}

/**
 * A machine `HTTP(S)_PROXY` without a `NO_PROXY` loopback exemption puts every
 * runtime `fetch` to `127.0.0.1` — the proxy core controller probe, admin health
 * checks, any client-adapter dial to a local service — into the machine
 * proxy's queue instead of the local socket (Bun honours the env around every
 * call and does NOT exempt loopback; verified on Bun 1.3.14). The gateway's
 * own controller dials bypass it (egress-proxy/loopback-http.ts), but every
 * other loopback fetch in the process still honours the env, and the machine
 * proxy pointing at THIS gateway's ingress is a self-route worth naming out
 * loud at boot. Returns the offending variable, or null when the env is clean.
 */
export function loopbackProxyEnvAdvisory(): ProxyEnvAdvisory | null {
  const candidates: Array<[string, string | undefined]> = [
    ['HTTP_PROXY', process.env.HTTP_PROXY],
    ['http_proxy', process.env.http_proxy],
    ['HTTPS_PROXY', process.env.HTTPS_PROXY],
    ['https_proxy', process.env.https_proxy],
  ];
  const found = candidates.find(([, value]) => (value ?? '').trim());
  if (!found) return null;
  const noProxy = (process.env.NO_PROXY ?? process.env.no_proxy ?? '').toLowerCase();
  const exempt = noProxy
    .split(/[,\s]+/)
    .map((token) => token.replace(/^\./, '').trim())
    .filter(Boolean);
  const loopbackExempt = ['127.0.0.1', 'localhost', '::1'].some((host) => exempt.includes(host));
  if (loopbackExempt || exempt.includes('*')) return null;
  const [variable] = found;
  return { variable: variable.toUpperCase(), value: (found[1] ?? '').trim() };
}

/**
 * A pattern hits when it matches `provider/modelId`, the bare provider, the bare
 * model id, or — for a call that has no model at all — the provider's own
 * `provider/` prefix.
 *
 * That last target exists because a model-LESS call (a quota read, a catalog
 * pull, a sign-in exchange) would otherwise be unreachable by the natural way
 * to write "everything under this provider": `qoder/*` requires a model
 * segment, so it silently matched inference ONLY and left the same provider's
 * quota traffic direct. Offering `provider/` (which `provider/*` matches, `*`
 * being allowed to match the empty string) makes one pattern cover the whole
 * provider. A model-scoped pattern like `workbuddy/gpt-*` still does NOT hit a
 * model-less call — there is no model to test, and guessing one would be wrong.
 */
function patternHits(pattern: string, match?: { provider?: string; model?: string }): boolean {
  if (!match) return false;
  const targets: string[] = [];
  if (match.model) targets.push(match.model);
  if (match.provider && match.model) targets.push(`${match.provider}/${match.model}`);
  else if (match.provider) {
    targets.push(match.provider);
    targets.push(`${match.provider}/`);
  }
  return targets.some((t) => globMatch(pattern, t));
}

let warnedInvalidProxyUrl = false;

/** True when this process's fetch understands the Bun `proxy` option. */
export function isBunRuntime(): boolean {
  return typeof (globalThis as { Bun?: unknown }).Bun !== 'undefined';
}

/**
 * The endpoint `proxy.enabled` actually dials, with no include/exclude gate.
 * `manual` uses `proxy.url`. `mihomo` uses the loopback mixed-port (ADR-0022)
 * and ignores `proxy.url`.
 *
 * Returns BOTH names for the endpoint, because the validation parse has them
 * anyway: `url` is dialable (userinfo included), `origin` is display-safe
 * (`URL.origin` drops userinfo). One parse, no second redaction helper call.
 */
function globalProxyEndpoint(): { url: string; origin: string } | undefined {
  const cfg = activeConfig;
  if (cfg?.mode === 'mihomo') {
    const port = cfg.mihomo?.mixedPort;
    const controller = cfg.mihomo?.controllerPort;
    if (!Number.isInteger(port) || port! < 1 || port! > 65535 || port === controller) return undefined;
    return mihomoMixedProxyEndpoint(port!, cfg.mihomo?.controllerSecret);
  }
  const url = (cfg?.url || '').trim();
  if (!url) return undefined;
  // Fail-safe: an unparseable / unsupported proxy URL would break every upstream
  // call at fetch time — warn once and fall back to direct instead.
  try {
    const parsed = new URL(url);
    if (
      parsed.protocol !== 'http:' &&
      parsed.protocol !== 'https:' &&
      parsed.protocol !== 'socks5:' &&
      parsed.protocol !== 'socks5h:'
    ) {
      throw new Error('scheme');
    }
    return { url, origin: proxyOrigin(parsed) };
  } catch {
    if (!warnedInvalidProxyUrl) {
      console.warn(
        `[Proxy] Invalid proxy.url "${url}" — expected http(s):// or socks5(h):// [user:pass@]host:port; ignoring proxy (direct).`,
      );
      warnedInvalidProxyUrl = true;
    }
    return undefined;
  }
}

/**
 * Display-safe origin for any proxy scheme. `URL.origin` is the string "null"
 * for non-special schemes (`socks5:`), so derive `scheme://host[:port]`
 * ourselves — userinfo is dropped for every scheme.
 */
function proxyOrigin(parsed: URL): string {
  return `${parsed.protocol}//${parsed.host}`;
}

/**
 * The outbound proxy endpoint with NO provider/model gating — `proxy.enabled` +
 * the effective endpoint, nothing else.
 *
 * `resolveEgress` answers "which egress for THIS provider/model" (includes /
 * excludes). Callers that already decided the egress themselves — the
 * ingress-proxy transit routes after the egress table (ADR-0018) — must not be
 * re-gated by a list that was never about hosts.
 *
 * Named `egress` (not `outbound`): "outbound" is the HOST SDK's axis
 * (`egressProxyFor`, ADR-0022), while this answers the core's own question —
 * where this machine's egress proxy is. It is the single place that turns
 * `proxy.enabled` + the endpoint into a dialable string; nothing else should
 * re-derive it.
 */
export function egressEndpointUrl(): string | undefined {
  const cfg = activeConfig;
  if (!cfg || cfg.enabled !== true) return undefined;
  return globalProxyEndpoint()?.url;
}

/**
 * Outbound endpoint for the INGRESS proxy's own dials (ADR-0018): unlike the
 * gateway's model fetch (http/https only), ingress egress accepts a `socks5://`
 * manual URL because the ingress dialer speaks SOCKS5 directly (CONNECT and
 * UDP ASSOCIATE). `mihomo` mode still names the loopback mixed port; callers
 * that need UDP translate it to SOCKS5 via {@link ingressUdpProxyEndpoint}.
 */
export type IngressProxyEndpointScheme = 'http' | 'https' | 'socks5';

export interface IngressProxyEndpoint {
  url: string;
  scheme: IngressProxyEndpointScheme;
  origin: string;
}

export function ingressProxyEndpoint(): IngressProxyEndpoint | undefined {
  const cfg = activeConfig;
  if (!cfg || cfg.enabled !== true) return undefined;
  if (cfg.mode === 'mihomo') {
    const port = cfg.mihomo?.mixedPort;
    const controller = cfg.mihomo?.controllerPort;
    if (!Number.isInteger(port) || port! < 1 || port! > 65535 || port === controller) return undefined;
    const endpoint = mihomoMixedProxyEndpoint(port!, cfg.mihomo?.controllerSecret);
    return { url: endpoint.url, scheme: 'http', origin: endpoint.origin };
  }
  const raw = (cfg.url || '').trim();
  if (!raw) return undefined;
  try {
    const parsed = new URL(raw);
    const scheme =
      parsed.protocol === 'socks5:' || parsed.protocol === 'socks5h:'
        ? 'socks5'
        : parsed.protocol === 'http:'
          ? 'http'
          : parsed.protocol === 'https:'
            ? 'https'
            : undefined;
    if (!scheme) return undefined;
    return { url: raw, scheme, origin: proxyOrigin(parsed) };
  } catch {
    return undefined;
  }
}

/**
 * UDP-capable upstream for the ingress UDP path (SOCKS5 UDP ASSOCIATE).
 * HTTP/HTTPS proxies cannot carry datagrams — those yield `undefined` (the
 * caller answers a refusal instead of silently dropping traffic).
 * `mihomo` mode dials the loopback mixed port with SOCKS5 auth: the mixed
 * inbound is HTTP + SOCKS5 on the same port, and its UDP relay honours the
 * same derived credential.
 */
export function ingressUdpProxyEndpoint(): { url: string; origin: string } | undefined {
  return ingressUdpProxyEndpointFrom(activeConfig);
}

/** Pure form re-exported for existing importers; implementation lives in a leaf module. */
export { ingressUdpProxyEndpointFrom } from './proxy-endpoint.js';

/** The live mihomo controller secret, used to derive the sealed loopback
 *  listener credentials (mixed port / TUN direct bypass). */
export function activeMihomoControllerSecret(): string | undefined {
  const secret = activeConfig?.mihomo?.controllerSecret;
  return typeof secret === 'string' && secret.trim() ? secret.trim() : undefined;
}

/**
 * Why a target resolved DIRECT. Six values, not one `undefined`: a caller that
 * cannot tell "the proxy is off" from "your rule excluded me" cannot report an
 * honest egress, and the ONE spelling of absence (`undefined` = direct) is the
 * silent trap this union closes.
 *
 * - `disabled`    — `proxy.enabled` is not true; nothing is proxied at all.
 * - `loopback`    — a local target is never proxied (cycle safety).
 * - `exclude`     — an `proxy.excludes` pattern matched this caller.
 * - `no-target`   — the caller supplied no `{ provider, model }` to test.
 * - `unlisted`    — the includes allowlist does not cover this caller (no list
 *   configured, or no pattern matched). The caller goes direct either way and
 *   the operator's fix is the same — add a matching include — so the two are
 *   deliberately NOT split into a second value.
 * - `no-endpoint` — an include DID name this caller (or the plugin asked for the
 *   proxy) and there is nothing usable to dial: `proxy.url` is missing/invalid,
 *   no valid `mihomo.mixedPort`, or `proxy.enabled` is off while the demand
 *   stands. This is a REFUSAL, not a fallback: `proxiedFetch` throws
 *   {@link OUTBOUND_REFUSED_MESSAGE} (502) instead of dialing direct, because a
 *   direct dial would put the operator's real address on traffic they
 *   explicitly asked to proxy — the silent leak the host axle already refuses.
 *   Remove the include (or fix the endpoint) to go direct deliberately.
 * - `plugin`      — no list decided this egress; the plugin-level switch or the
 *   package's own request did (ADR-0022 amendment). "My split did not apply" and
 *   "the plugin asked for direct" are different operator fixes, so they are not
 *   the same value.
 *
 * Each remaining value is a different operator fix, which is why they are not
 * collapsed into one `undefined`.
 */
export type EgressDirectReason =
  | 'disabled'
  | 'loopback'
  | 'exclude'
  | 'no-target'
  | 'unlisted'
  | 'no-endpoint'
  | 'plugin';

/**
 * A plugin's own answer about the outbound egress, passed through `host.fetch` and
 * `host.egressProxyFor` (ADR-0022 amendment).
 *
 * Named `Egress` rather than `Proxy` on purpose: `ProxyMode` / `proxy.mode` is
 * already taken in this repo for "manual URL or mihomo core" (the ENDPOINT
 * choice, `config/types.ts`), while this is the EGRESS choice — through the
 * outbound proxy, around it, or whatever the provider/model split says.
 *
 * `'inherit'` — the default, and what an omitted argument means — states the
 * package has no opinion: the operator's plugin-level switch decides, then the
 * provider/model split, exactly as before this mode existed. `'proxy'` names the
 * operator's outbound proxy (the same endpoint an `includes` hit resolves to,
 * never an address); `'direct'` states the package needs no proxy.
 */
export type PluginEgressMode = 'inherit' | 'proxy' | 'direct';

/**
 * The egress verdict for ONE target — the single resolution point for the
 * provider/model axis (ADR-0018 / ADR-0022). Explicit by construction: a caller
 * reads `mode`, never the absence of a field.
 *
 * A proxied verdict carries BOTH names for its endpoint, because they have
 * different audiences: `url` is dialable (userinfo included) and `origin` is
 * display-safe (userinfo stripped). A caller that renders or reports takes
 * `origin`; only a caller that DIALS may read `url`, and it must never persist
 * or forward it.
 *
 * `wantsProxy` is the INTENT, kept separate from `mode` for one case only:
 * `no-endpoint` means "this caller was demanded to use the proxy and there is
 * nothing to dial". The dialing helper refuses it, but a caller that only REPORTS
 * must not render that as a direct dial — nothing was dialed. Read `mode` for the
 * egress, `wantsProxy` for what the operator asked for.
 *
 * `reason: 'plugin'` says the plugin-level answer decided this egress rather than
 * the provider/model split.
 */
export type EgressVerdict =
  | { mode: 'direct'; reason: EgressDirectReason; wantsProxy?: boolean }
  | { mode: 'proxy'; url: string; origin: string; reason: 'include' | 'plugin' };

/** Resolve the egress for a target. `match` identifies the logical caller
 *  ({ provider, model }) for list evaluation; omit it for unlisted infra calls.
 *
 *  `egress` is the plugin-level answer (ADR-0022 amendment), already folded by
 *  the host SDK so the operator's switch and the package's own request never
 *  both speak. Its ladder, and nothing more:
 *
 *  1. loopback stays direct — cycle safety is not a setting;
 *  2. `'proxy'` names the operator's endpoint, and a missing one is
 *     `no-endpoint` (a refusal), never a silent direct dial;
 *  3. `'direct'` goes direct, reported as `plugin`;
 *  4. `'inherit'` (or omitted) is the untouched default: the provider/model
 *     split decides exactly as it did before this argument existed.
 */
export function resolveEgress(
  targetUrl: string,
  match?: { provider?: string; model?: string },
  egress?: PluginEgressMode
): EgressVerdict {
  const cfg = activeConfig;
  if (isLoopbackUrl(targetUrl)) return { mode: 'direct', reason: 'loopback' };
  if (egress === 'proxy') {
    const endpoint = cfg?.enabled === true ? globalProxyEndpoint() : undefined;
    return endpoint
      ? { mode: 'proxy', url: endpoint.url, origin: endpoint.origin, reason: 'plugin' }
      : { mode: 'direct', reason: 'no-endpoint', wantsProxy: true };
  }
  if (egress === 'direct') return { mode: 'direct', reason: 'plugin' };
  // An EXCLUDE is its own explicit "go direct" demand on this caller, so it is
  // resolved FIRST — before the global switch is read. Otherwise turning
  // `proxy.enabled` off would mask an exclude as `no-endpoint` (refused) and a
  // provider the operator deliberately pinned to direct would start failing.
  // Precedence is the ADR-0022 one: excludes, then the allowlist.
  if (cfg?.excludes?.length && cfg.excludes.some((p) => patternHits(p, match))) {
    return { mode: 'direct', reason: 'exclude' };
  }
  // An EXPLICIT include is the operator's demand for the proxy on this caller,
  // and it outranks the global switch's off state: turning `proxy.enabled` off
  // while an include still names a provider must NOT silently send that
  // provider out over the machine's real address. It resolves to `no-endpoint`
  // (refused at dial time) so the operator either fixes the proxy or removes the
  // include deliberately.
  const included =
    !!cfg?.includes?.length && !!match && cfg.includes.some((p) => patternHits(p, match));
  if (!cfg || cfg.enabled !== true) {
    return included
      ? { mode: 'direct', reason: 'no-endpoint', wantsProxy: true }
      : { mode: 'direct', reason: 'disabled' };
  }
  if (!cfg.includes?.length) return { mode: 'direct', reason: 'unlisted' };
  if (!match) return { mode: 'direct', reason: 'no-target' };
  // No list, or a list that does not cover this caller: same egress, same operator
  // fix (add a matching include), so ONE reason covers both.
  if (!included) return { mode: 'direct', reason: 'unlisted' };
  const endpoint = globalProxyEndpoint();
  return endpoint
    ? { mode: 'proxy', url: endpoint.url, origin: endpoint.origin, reason: 'include' }
    : { mode: 'direct', reason: 'no-endpoint', wantsProxy: true };
}

/**
 * The proxy URL for a target, or `undefined` for direct — the PROJECTION of
 * {@link resolveEgress} that every dial site consumes. New seams take the
 * verdict; this stays because handing a string to `fetch({ proxy })` is what
 * the transport needs. Never re-derive the lists here: one resolver, one
 * answer.
 */
export function resolveProxyUrl(
  targetUrl: string,
  match?: { provider?: string; model?: string },
  egress?: PluginEgressMode
): string | undefined {
  const verdict = resolveEgress(targetUrl, match, egress);
  return verdict.mode === 'proxy' ? verdict.url : undefined;
}

/**
 * Redact a proxy URL to its origin (`scheme://host:port`). Proxy URLs may
 * embed credentials (`http://user:pass@host:8080`) — capture must never
 * persist userinfo, and the origin is all you need to debug "which proxy
 * did this request take".
 */
export function redactProxyUrl(url: string): string {
  try {
    return proxyOrigin(new URL(url));
  } catch {
    return 'invalid-proxy-url';
  }
}

/**
 * The provider axle's refusal when the operator DEMANDED the proxy and the
 * machine has no usable endpoint (`no-endpoint`: `proxy.enabled` is on, an
 * include matched this provider/model, but the endpoint is missing or
 * unparseable). This is NOT a fallback candidate: dialing direct here would put
 * the operator's real IP on a request they explicitly asked to route through
 * their proxy — the exact silent leak the host axle already refuses with
 * {@link EGRESS_UNAVAILABLE_MESSAGE}. Spelled once, mirrored from that message so
 * both axles name the same fix.
 */
export const OUTBOUND_REFUSED_MESSAGE =
  'Outbound proxy: this call is routed through the proxy (proxy.includes, or the plugin\'s own egress setting), but no usable ' +
  'proxy endpoint is configured — enable `proxy.enabled` with a valid URL (or a mihomo core), fix the endpoint, ' +
  'or remove the include / set the plugin to direct to go direct.';

/** The error a refused provider dial throws. Status 502 so every surface maps it
 *  to a gateway failure instead of a 499/abort, and `errorBody` carries the
 *  operator fix. */
export class OutboundEgressRefusedError extends Error {
  status = 502;
  code = 'outbound_egress_refused';
  errorBody: string;
  constructor(target: string) {
    super(OUTBOUND_REFUSED_MESSAGE);
    this.name = 'OutboundEgressRefusedError';
    this.errorBody = OUTBOUND_REFUSED_MESSAGE;
    void target;
  }
}

function fetchInputUrl(input: Parameters<typeof fetch>[0]): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

async function proxyFetchInit(input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<RequestInit> {
  if (!(input instanceof Request)) return init ?? {};
  const method = init?.method ?? input.method;
  const headers = new Headers(input.headers);
  if (init?.headers) new Headers(init.headers).forEach((value, key) => headers.set(key, value));
  const body = init?.body ?? (method === 'GET' || method === 'HEAD' ? undefined : await input.clone().arrayBuffer());
  return { ...init, method, headers, ...(body !== undefined ? { body } : {}), signal: init?.signal ?? input.signal };
}

/**
 * A genuinely direct application request, with the TUN safety boundary applied.
 * Without TUN this is byte-for-byte the runtime fetch path. With a marker, all
 * non-loopback requests enter the sealed DIRECT listener; an unavailable
 * listener is an explicit failure, never a raw-dial fallback.
 */
export const directFetch: typeof fetch = async (input, init) => {
  const url = fetchInputUrl(input);
  if (isLoopbackUrl(url)) return fetch(input, init);
  const bypass = activeTunDirectProxyUrl();
  if (bypass) return fetchViaProxy(url, await proxyFetchInit(input, init), bypass);
  if (tunCaptureRequiresDirectBypass()) throw new Error(TUN_DIRECT_UNAVAILABLE_MESSAGE);
  return fetch(input, init);
};

/** fetch wrapper honoring proxy.url + includes/excludes matching. `egress` is
 *  the plugin-level answer folded by the host SDK (see {@link PluginEgressMode}). */
export async function proxiedFetch(
  url: string,
  init: RequestInit = {},
  match?: { provider?: string; model?: string },
  egress?: PluginEgressMode
): Promise<Response> {
  // Outbound client identity shaping (ADR-0052). The INBOUND request is
  // untouched — routing, capture and client-profile memory still see exactly
  // what the harness sent; this is the last hop before an upstream dial, and
  // it is the only place the identity headers are shaped. Headers only: the
  // body is the operator's prompt and a gateway never edits it.
  const outbound = applyOutboundIdentity(init);
  const verdict = resolveEgress(url, match, egress);
  if (verdict.mode === 'proxy') return fetchViaProxy(url, outbound, verdict.url);
  // `no-endpoint` — the operator asked for the proxy on this provider and there
  // is nothing to dial. REFUSE: a direct dial would leak the real IP on exactly
  // the traffic they tried to protect. Every other direct reason (disabled /
  // loopback / exclude / unlisted / no-target) is a genuine "go direct".
  if (verdict.reason === 'no-endpoint') throw new OutboundEgressRefusedError(url);
  // A `direct` verdict hands the request to the runtime's own `fetch`, which is
  // NOT necessarily the machine's address: Bun honours `HTTP_PROXY` /
  // `HTTPS_PROXY` from the environment around every call, and `mihomo.ts`
  // documents the same for `node:http`/`node:https`. So an install launched
  // behind a shell export lands its direct verdicts on that proxy's rules. This
  // seam does not scrub the variables (an operator's launch environment is not
  // ours to rewrite), which is why `egress: 'direct'` means "the operator's
  // model-scoped split did not select the proxy" — never a claim about the
  // machine's own IP. A proxy-bypass guarantee needs an explicit `fetchViaProxy`
  // or a scrubbed child, not a direct verdict.
  return directFetch(url, outbound);
}

/**
 * fetch through an EXPLICIT proxy endpoint, bypassing the `proxy.enabled` /
 * include-exclude policy. Callers that already decided the egress themselves
 * (the geo download routes, ADR-0022) name the endpoint they mean. Bun honors
 * the `proxy` option; Node's fetch cannot, so the request opens the proxy.
 */
export async function fetchViaProxy(url: string, init: RequestInit, proxy: string): Promise<Response> {
  const endpoint = resolveTunProxyEndpoint(proxy);
  if (endpoint.mode === 'blocked') throw new Error(TUN_UPSTREAM_UNAVAILABLE_MESSAGE);
  if (isBunRuntime() && !isSocksProxyUrl(endpoint.url)) {
    return fetch(url, { ...init, proxy: endpoint.url } as RequestInit & { proxy: string });
  }
  return nodeProxiedFetch(url, init, endpoint.url);
}

/** True when the endpoint speaks SOCKS5 (either `socks5://` or remote-DNS `socks5h://`). */
function isSocksProxyUrl(proxyUrl: string): boolean {
  try {
    const protocol = new URL(proxyUrl).protocol;
    return protocol === 'socks5:' || protocol === 'socks5h:';
  } catch {
    return false;
  }
}
