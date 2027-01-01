import type { EffortFallback, ReasoningEffort, TierLevel, WorkProfile } from '../types/router.js';
import type {
  CapabilityMediaFallbackPolicy,
  CapabilityPinSwitchPolicy,
  IngressForwardTcpMode,
  IngressForwardUdpMode,
  IngressProxyRule,
  InterceptPosture,
  MihomoCustomRule,
  MihomoRuleProvider,
  PriceLabel,
} from './types.js';

/**
 * Single source of truth for magic defaults that previously lived as
 * independently-declared literals in multiple modules (config defaults,
 * runtime fallbacks, CLI fallbacks, cross-cutting guards). Import from here;
 * never re-declare the literal locally.
 */

/**
 * UTF-8 bytes per token for prompt-size estimates. The gateway has no
 * tokenizer. 3.6 is the ratio measured on production agent traffic
 * (`docs/design/prefix-overhead.md`): ASCII JSON and English prose land near
 * 3.5–4 bytes/token. The context-budget gate and the console prefix advisory
 * share this figure. Dividing by 2 counted the same prompt at nearly twice
 * the upstream bill and refused requests the model had just served.
 */
export const PROMPT_BYTES_PER_TOKEN = 3.6;

/**
 * Gateway listen port when neither the `PORT` env lever nor a config.yaml
 * `port:` names one. Matches the packaged/desktop sidecar default
 * (`OCR_DEFAULT_PORT`, the Rust shell's `PORT`) so a bare CLI boot, the
 * install, and the console's own snippets all advertise the same number.
 * Deliberately NOT 3000: that is the default of half the JS dev tooling on a
 * workstation (Grafana, CRA, Next, Rails…) and squats the port a gateway needs.
 */
export const DEFAULT_GATEWAY_PORT = 4000;

/**
 * Listen port for `bun run dev` (scripts/dev.ts), pinned for the backend AND
 * the Vite proxy so the two can never disagree. Kept apart from
 * DEFAULT_GATEWAY_PORT on purpose: the dev stack must be able to run beside an
 * installed desktop gateway, and 4700 sits outside the crowded 3000/4000/
 * 5000/8000 dev ranges. Override with `PORT=` (bare `bun run dev` keeps this).
 */
export const DEFAULT_DEV_PORT = 4700;

/**
 * Console listen port for the Vite dev server (`bun run dev`). Print in
 * scripts/dev.ts and bind in frontend/vite.config.ts MUST read this one value:
 * with `strictPort` a mismatch no longer degrades into a silent `:5174`
 * fallback, it aborts the stack, so the number the launcher announces has to be
 * the number Vite will accept. Mirror lives in frontend/src/lib/defaults.ts.
 */
export const DEFAULT_DEV_CONSOLE_PORT = 5173;

/**
 * BUFFERED provider call (`createCompletion`) wall-clock cap when
 * `provider.timeoutMs` is unset — 30 MINUTES.
 *
 * Why 30 and not 2 h: a buffered call has NO progress signal, so the wall clock
 * is its only bound — and while it runs it holds the request, a credential's
 * concurrency/quota and the client's patience. A timeout is retriable, so one
 * attempt cap would be multiplied by the chain: `retry.inplace.budgetMs` stops
 * a SECOND in-place dial on the same candidate, and `retry.totalBudgetMs`
 * (this value by default) is the wall-clock ceiling on the whole chain of
 * candidates, so the hops cannot add up past one attempt's worth. 30 min is
 * already ~3× the ceiling vendors impose on non-stream calls (Anthropic's SDK
 * floors its dynamic timeout at 10 min for a non-streaming large-max_tokens
 * request), so it never truncates a legitimate answer while it still caps a
 * dead socket. Override per provider with `provider.timeoutMs`.
 */
export const DEFAULT_PROVIDER_TIMEOUT_MS = 30 * 60 * 1000;

/**
 * Wall-clock ceiling for ONE request's entire retry chain
 * (`retry.totalBudgetMs`): every candidate the pool may dial plus their
 * in-place ladders, measured from the pool's first dial.
 *
 * Why it exists: `DEFAULT_PROVIDER_TIMEOUT_MS` bounds one ATTEMPT, and a chain
 * of N candidates multiplied it into an unbounded client wait — N × 30 min
 * with no deadline anywhere in the pool.
 * The in-place budget stops a second dial on the SAME candidate, but every
 * failover hop is a candidate of its own and kept its own full attempt.
 *
 * The FIRST dial is never gated (a budget below one attempt would otherwise
 * refuse every request); the ceiling only refuses to START another candidate,
 * and it clamps what is left of each candidate's in-place ladder. Default =
 * one full provider attempt, so a single slow-but-legitimate answer still fits.
 */
export const DEFAULT_RETRY_TOTAL_BUDGET_MS = DEFAULT_PROVIDER_TIMEOUT_MS;

/**
 * Failover polling window for one request (`retry.failover.windowMs`, 180 s):
 * the pool keeps walking healthy candidates until one succeeds or this window
 * expires — there is no attempt-count cap any more. Measured from the pool's
 * first dial, shared across the lite-lead cascade and the direct path, and
 * clamped into the request ceiling `retry.totalBudgetMs` (the effective pool
 * deadline is the earlier of the two). Like `totalBudgetMs`, the window only
 * refuses to START another candidate; an in-flight dial stays bounded by the
 * provider timeout.
 */
export const DEFAULT_FAILOVER_WINDOW_MS = 180_000;
export const FAILOVER_WINDOW_MIN_MS = 1_000;
export const FAILOVER_WINDOW_MAX_MS = 900_000;

/**
 * STREAMED provider call (`createStream`) wall-clock cap when
 * `provider.streamTimeoutMs` is unset — 60 MINUTES.
 *
 * Deliberately larger than the buffered cap: the streamed path carries a
 * progress signal, so liveness is enforced by `DEFAULT_STREAM_IDLE_TIMEOUT_MS`
 * (silence), and the only thing this cap must clear is the largest legitimate
 * single answer — about 128 k output tokens at a slow 50 tok/s ≈ 43 min. A
 * stream still trickling bytes past an hour is a runaway loop, not an answer.
 */
export const DEFAULT_STREAM_TIMEOUT_MS = 60 * 60 * 1000;

/**
 * SSE idle watchdog for the streamed provider call: abort after this long
 * WITHOUT A SINGLE BYTE (keep-alive comments and `ping` frames count as
 * progress). Five minutes of total silence means a dead connection, while a
 * long thinking phase that streams deltas never trips it — which is what lets
 * the TOTAL cap above be an hour without letting a hung socket linger.
 * Override per provider with `provider.streamIdleTimeoutMs`.
 */
export const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 300_000;

/**
 * Wall-clock ceiling for the in-place retry ladder on ONE candidate model
 * (`retry.inplace.budgetMs`), measured from that candidate's first dial.
 *
 * Why a clock and not just an attempt count: `retry.inplace.maxAttempts` caps
 * how many times we re-dial, but says nothing about how long the FAILED dial
 * already took. `network_timeout` is an in-place-retriable cause and the
 * buffered cap above is 30 minutes, so an attempt-count-only rule re-pays a
 * half-hour timeout before a candidate that may answer in one second is ever
 * tried. A guess is cheap only while the attempt was cheap — once the budget
 * is spent, the next step has to be a different candidate.
 *
 * 2 s is the shape of a fast 503 (the endpoint ANSWERED — it refused), so the
 * ladder still gets its short retries and the KV cache stays usable. A
 * provider-STATED wait (`Retry-After`) is not a guess and is bounded by
 * `retry.inplace.maxRateLimitWaitMs` instead; the budget only asks that it was
 * not already blown before the failure.
 */
export const DEFAULT_INPLACE_RETRY_BUDGET_MS = 2_000;

/**
 * Extra in-place retry attempts on ONE candidate model
 * (`retry.inplace.maxAttempts`, default 2) — e.g. a transient 503 is retried
 * twice with exponential backoff before the pool moves to the next candidate.
 * Applies uniformly to every candidate (no last-hope widening): the operator's
 * configured count is the exact count. Bounded by
 * `retry.inplace.budgetMs` and the pool deadline.
 */
export const DEFAULT_INPLACE_RETRY_MAX_ATTEMPTS = 2;
export const INPLACE_RETRY_MAX_ATTEMPTS_MAX = 10;

/** Base backoff for the in-place ladder (`retry.inplace.backoffMs`, default
 *  200 ms): `backoffMs * 2^attempt + jitter`. */
export const DEFAULT_INPLACE_RETRY_BACKOFF_MS = 200;
export const INPLACE_RETRY_BACKOFF_MAX_MS = 10_000;
/** Jitter added to the in-place backoff (`retry.inplace.jitterMs`, default 100 ms). */
export const DEFAULT_INPLACE_RETRY_JITTER_MS = 100;

/**
 * Synthetic health-probe wall-clock bound (backend/src/resilience/health-prober.ts).
 * A 1-token liveness ping should answer in seconds, and one hung upstream must
 * never stall the whole sweep (the sweep's re-entry guard would otherwise stay
 * held). Deliberately much shorter than DEFAULT_PROVIDER_TIMEOUT_MS: a probe is
 * evidence, not serving work. Known consequence — a provider that legitimately
 * needs longer than this for a 1-token completion (long prefill / cold queue)
 * fails every probe; and because a probe timeout classifies SERVICE_UNAVAILABLE
 * at model scope, every such cycle re-OPENs EVERY existing tuple of that model
 * with a fresh escalated cooldown (not just the probed one).
 * `circuitBreaker.activeProbing` stays off by default for exactly that reason.
 */
export const DEFAULT_PROBE_TIMEOUT_MS = 30_000;

/**
 * One quota probe's wall clock (the DSL runner, code adapters, and the
 * plugin-host seam when the operator left `quotaProbes.settings.timeoutMs`
 * unset). Shorter than the capability probe above: quota is a meter read on a
 * key we already hold, and the cadence — not this number — decides whether a
 * slow vendor is worth waiting for. Every failed attempt keeps the previous
 * values and marks them stale, so a timeout costs a stale badge, never a
 * missing number.
 */
export const DEFAULT_QUOTA_PROBE_TIMEOUT_MS = 10_000;

/**
 * Default snapshot TTL for a SUBSCRIPTION-window quota probe (5 min). A window
 * cap (session / weekly / monthly) moves as the account spends, not per
 * second, and the vendor's own usage surfaces are not real-time either; 5 min
 * keeps the badge honest without turning the scheduler into a poller that the
 * upstream rate-limits (a 429 gates that provider only, ADR-0009 §7).
 *
 * Per-entry `cacheTtlMs` overrides this (clamped [1 min, 24 h]); code adapters
 * use it as their default.
 */
export const DEFAULT_QUOTA_CACHE_TTL_MS = 5 * 60_000;

/**
 * Default snapshot TTL for a BALANCE / CREDIT probe (2 min). A cash balance
 * moves with every spend, so it earns a shorter window than a subscription
 * cap — still well above the vendor dashboards' own update granularity.
 */
export const DEFAULT_QUOTA_BALANCE_CACHE_TTL_MS = 2 * 60_000;

/**
 * Quota scheduler tick (how often the due list is checked) when
 * `quota.intervalMs` is unset. The tick does NOT probe every credential — one is
 * probed only when its own cacheTtl has elapsed — so 30 s buys finer due-date
 * granularity (relevant at the 1 min floor) at no upstream cost. It is
 * deliberately separate from `DEFAULT_PROBE_INTERVAL_MS`, which the active
 * health prober shares.
 */
export const DEFAULT_QUOTA_PROBE_INTERVAL_MS = 30_000;

/** Ingress-proxy listen port when `ingressProxy.port` is unset. */
export const DEFAULT_INGRESS_PROXY_PORT = 4555;

/**
 * Loopback SOCKS5 listener port when `ingressProxy.socksPort` is unset. The
 * SOCKS5 inlet carries raw TCP CONNECT and SOCKS5 UDP ASSOCIATE into the same
 * rule table / egress policy as the HTTP ingress: system-proxy mode points the
 * OS SOCKS proxy at it and TUN capture hands UDP datagrams to it.
 */
export const DEFAULT_INGRESS_PROXY_SOCKS_PORT = 4556;

/** Raw TCP forwarding policy default: follow the ordered ingress rule table. */
export const DEFAULT_INGRESS_FORWARD_TCP: IngressForwardTcpMode = 'rules';
/** UDP forwarding policy default: refuse UDP (QUIC falls back to TCP). */
export const DEFAULT_INGRESS_FORWARD_UDP: IngressForwardUdpMode = 'reject';

/**
 * Ingress-proxy listen host when `ingressProxy.host` is unset. The inbound
 * proxy has NO credential (ADR-0008 §3), so loopback is not merely the default
 * — it is the ONLY admissible bind (see `assertIngressProxyBindSafety`).
 */
export const DEFAULT_INGRESS_PROXY_HOST = '127.0.0.1';

/**
 * Fresh-install rule table (ADR-0018, Revision 4; catch-all egress `auto`,
 * Revision 9): one catch-all — blind-tunnel every host and send it through the
 * outbound proxy when one is configured, otherwise direct. Inert until
 * `ingressProxy.enabled` is on (the listener ships disabled, so this seed routes
 * nothing by itself). `auto` (not `proxy`) because the catch-all is a blanket
 * default: a missing outbound endpoint must not refuse every unclaimed host with
 * a 502, while a specific `proxy` row still does exactly that.
 *
 * The seed is PASSTHROUGH, not intercept: interception is decided by the
 * capability set (the hosts a live client-gateway plugin claims, plus rows an
 * operator writes `ingress: intercept`), so a seed that decrypted everything
 * made ~92% of a real machine's TLS a side effect of installing a gateway —
 * with the trust store of every non-Bun TLS stack (IDEA's per-host
 * `<config>/ssl/cacerts`, pinned clients) as the blast radius. `reject` is
 * never seeded — shipping a blocklist would break traffic nobody asked to
 * block.
 */
export const DEFAULT_INGRESS_PROXY_RULES: IngressProxyRule[] = [
  { match: '*', ingress: 'passthrough', egress: 'auto' },
];

/**
 * Ingress-proxy interception posture when `ingressProxy.intercept` is unset or
 * unreadable (ADR-0018 Revision 4): decrypt only what a capability declares
 * (plugin claims + explicit `ingress: intercept` rows); everything else is a
 * blind tunnel. `'all'` is the explicit audit posture and is never a default.
 */
export const DEFAULT_INGRESS_PROXY_INTERCEPT: InterceptPosture = 'claims';

/** Ingress-proxy access log: day-file retention for the persisted JSONL (auto-cleanup). */
export const DEFAULT_PROXY_ACCESS_LOG_PERSIST_DAYS = 7;
/**
 * Plugin activity log (`plugins/activity/<id>/YYYY-MM-DD.jsonl`): how many
 * local calendar days to keep. Job-level rows only (check-in, catalog refresh);
 * every write prunes older day files. Not operator-tunable yet — a drift twin
 * of the proxy access-log knob would be premature for a new ledger.
 */
export const DEFAULT_PLUGIN_ACTIVITY_RETENTION_DAYS = 14;
/** Soft cap on the human `message` field of one activity row. */
export const DEFAULT_PLUGIN_ACTIVITY_MESSAGE_MAX_CHARS = 400;
/**
 * Ingress-proxy access log: per-side INLINE capture cap when
 * `ingressProxy.accessLog.bodyBytes` is unset (1 MiB). Bounds the memory ring
 * and the JSONL rows — a browsing proxy otherwise buffers whole downloads in
 * the heap. A body that outgrows the cap spills to a raw body file while
 * persistence is on, so the default costs no captured bytes.
 */
export const DEFAULT_PROXY_ACCESS_LOG_BODY_BYTES = 1_048_576;
/**
 * Traffic feed display windows. TWO numbers, two different costs:
 * - DISSECT — the per-side prefix the read path hands the plugin dissector.
 *   The route allocates only `min(fileSize, window)` per side, so the cost
 *   tracks the bodies actually on disk (most rows are kilobytes), not the
 *   window itself; 256 KiB is the compromise between protocol visibility and
 *   the per-row read the 500-row tail pays on every poll.
 * - BODY PREVIEW — the most the console renders of a body it loads through
 *   the opaque token. Paid once, on drawer open, and the row payload never
 *   carries it, so it can be generous (1 MiB — the proxy log's inline budget).
 * Bodies beyond either window are one download away
 * (`/api/admin/traffic-body/:token`).
 */
export const DEFAULT_TRAFFIC_DISSECT_WINDOW_BYTES = 262_144;
export const DEFAULT_TRAFFIC_BODY_PREVIEW_BYTES = 1_048_576;

/** Observation-plane retention (requestCapture, tracePersist, sessionSnapshots;
 *  the factory default is 30 days — a 7-day window read as "restart lost my
 *  history", while the config key itself stays operator-tunable).
 *  Mirrors frontend `frontend/src/lib/defaults.ts` DEFAULT_RETENTION_DAYS. */
export const DEFAULT_RETENTION_DAYS = 30;

/** `tracePersist.maxTotalMB` budget for the per-env trace database (3 GiB;
 *  the sweep gauges the database's allocated bytes and trims the oldest trace
 *  rows once exceeded). Mirrors frontend
 *  `frontend/src/lib/defaults.ts` DEFAULT_TRACE_PERSIST_MAX_TOTAL_MB. */
export const DEFAULT_TRACE_PERSIST_MAX_TOTAL_MB = 3072;

/** TraceTracker in-memory ring capacity (backend/src/trace/tracker.ts): the hot
 *  cache and boot-replay window (this many newest persisted traces). It is NOT
 *  the history boundary — session rosters, per-session traces, aggregates and
 *  paged queries read the durable store, so a store larger than this window
 *  never shrinks what the console lists. */
export const TRACE_RING_CAPACITY = 20_000;
/** Durable hourly usage rollup retention (calendar heatmap & long-range usage). */
export const DEFAULT_USAGE_ROLLUP_RETENTION_DAYS = 366;
/** Day-file retention clamp bounds (config input is clamped into this range). */
export const PROXY_ACCESS_LOG_PERSIST_DAYS_MIN = 1;
export const PROXY_ACCESS_LOG_PERSIST_DAYS_MAX = 365;

/**
 * Ingress-proxy concurrent-socket cap when `ingressProxy.maxConnections` is
 * unset. Every accepted socket holds an fd and, once MITM'd, a loopback peer —
 * an unbounded listener is a local fd-exhaustion vector (one client can open
 * CONNECTs faster than the OS reclaims them).
 */
export const DEFAULT_INGRESS_PROXY_MAX_CONNECTIONS = 512;
/** Connection-cap clamp bounds (config input is clamped into this range). */
export const INGRESS_PROXY_MAX_CONNECTIONS_MIN = 16;
export const INGRESS_PROXY_MAX_CONNECTIONS_MAX = 8192;


/**
 * Mihomo (formerly Clash Meta) mixed-port when `proxy.mihomo.mixedPort` is unset.
 * The gateway's outbound calls dial the loopback mixed-port with the derived
 * authentication credential while `proxy.mode` is `mihomo` (ADR-0022). 7890 is
 * mihomo's own default.
 */
export const DEFAULT_MIHOMO_MIXED_PORT = 7890;

/** External-controller port when `proxy.mihomo.controllerPort` is unset. */
export const DEFAULT_MIHOMO_CONTROLLER_PORT = 9090;

/** Selector group written into the generated mihomo config. */
export const DEFAULT_MIHOMO_GROUP = 'PROXY';
/** Reserved model-route target; commas are not valid new endpoint/group names. */
export const PRIMARY_PROXY_TARGET = '@ocr,primary';

/**
 * Subscription refresh interval (seconds) when a subscription omits `interval`.
 * Mihomo's proxy-provider `interval` is seconds. Clamped on load.
 */
export const DEFAULT_MIHOMO_SUB_INTERVAL_SEC = 3600;
export const MIHOMO_SUB_INTERVAL_MIN_SEC = 300;
export const MIHOMO_SUB_INTERVAL_MAX_SEC = 86_400;

/**
 * Delay-test cadence (seconds) for an automatic group (`url-test` / `fallback` / `load-balance`)
 * when `proxy.mihomo.groupInterval` is unset. The interval is the failure
 * DETECTION window, not just a display refresh: a member that dies stays
 * selected — and its latency reading stays stale — until the next cycle, so a
 * dead node costs up to one interval of real traffic. Mihomo's own 300 s
 * default leaves that window at five minutes; the gateway ships one minute.
 */
export const DEFAULT_MIHOMO_GROUP_INTERVAL_SEC = 60;
/**
 * Bounds for `proxy.mihomo.groupInterval`. Every cycle issues one real request
 * per member THROUGH that member, so 30 s is the fastest cadence that still
 * leaves a subscription-sized node list alone (mihomo's runner up is 10 s).
 */
export const MIHOMO_GROUP_INTERVAL_MIN_SEC = 30;
export const MIHOMO_GROUP_INTERVAL_MAX_SEC = 86_400;
/** How much faster (ms) a candidate must be before `url-test` switches. */
export const DEFAULT_MIHOMO_GROUP_TOLERANCE_MS = 50;
/** Upper bound for `proxy.mihomo.groupTolerance`: past a few seconds the
 *  tolerance stops describing jitter and starts describing an outage. */
export const MIHOMO_GROUP_TOLERANCE_MAX_MS = 5000;
/** Upper bound on operator-authored proxy groups in `proxy.mihomo.groups`. */
export const MIHOMO_GROUPS_MAX = 32;

/**
 * URL mihomo fetches for group health checks and console delay tests. This is
 * mihomo's own `DefaultTestURL` — a 204 endpoint (no body, one RTT) and the
 * de-facto Clash-ecosystem convention — and it is configurable because it must
 * be reachable from the machine AND through the nodes (a global default is not
 * reachable everywhere).
 */
export const DEFAULT_MIHOMO_TEST_URL = 'https://www.gstatic.com/generate_204';

/**
 * Leak-safe DNS defaults for the generated proxy core config: encrypted DoH
 * endpoints addressed by IP literal (no bootstrap hostname lookup), dialed
 * through the outbound group / TUN upstream proxy. `system` is accepted in an
 * explicit operator list but is never the default — under TUN the OS resolver
 * is the plaintext path that leaks.
 */
export const DEFAULT_MIHOMO_DNS_NAMESERVERS = [
  'https://1.1.1.1/dns-query',
  'https://8.8.8.8/dns-query',
];
/** Region-neutral default direct resolver when DNS split mode is enabled. */
export const DEFAULT_MIHOMO_DNS_DIRECT_NAMESERVERS = ['system'];
/** Optional encrypted Mainland China DoH resolvers offered as a regional preset. */
export const MIHOMO_CN_DNS_DIRECT_NAMESERVERS = [
  'https://223.5.5.5/dns-query',
  'https://1.12.12.12/dns-query',
];
/** Cap on operator-configured upstream resolvers per config. */
export const MIHOMO_DNS_NAMESERVERS_MAX = 8;
/** Cap on offline-managed rule-set providers per config. */
export const MIHOMO_RULE_PROVIDERS_MAX = 64;
/** Maximum byte size allowed for a downloaded or previewed rule-set file. */
export const MIHOMO_RULESET_MAX_BYTES = 32 * 1024 * 1024;
/** Advisory staleness threshold (days) for downloaded rule-set files. */
export const MIHOMO_RULESET_STALE_DAYS = 14;
/** SWR cache TTL (ms) for the remote MetaCubeX rule-set catalog. */
export const MIHOMO_RULESET_CATALOG_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * Baseline direct rules shipped with the generated proxy core config (ADR-0022):
 * loopback, RFC1918, CGNAT, link-local and the IPv6 ULA / link-local ranges
 * must never enter the tunnel. They are the only direct defaults the gateway
 * can guarantee without a geo database — `GEOIP`/`GEOSITE` rows need downloaded
 * data files and are offered as an explicit console preset instead.
 *
 * Seeded into `proxy.mihomo.rules` only while that key is absent. Once the
 * operator touches the list (including deleting every row) the saved list is
 * authoritative and the defaults never come back on their own.
 */
export const MIHOMO_LAN_DIRECT_RULES: MihomoCustomRule[] = [
  { type: 'IP-CIDR', payload: '127.0.0.0/8', target: 'DIRECT', source: 'default' },
  { type: 'IP-CIDR', payload: '10.0.0.0/8', target: 'DIRECT', source: 'default' },
  { type: 'IP-CIDR', payload: '172.16.0.0/12', target: 'DIRECT', source: 'default' },
  { type: 'IP-CIDR', payload: '192.168.0.0/16', target: 'DIRECT', source: 'default' },
  { type: 'IP-CIDR', payload: '169.254.0.0/16', target: 'DIRECT', source: 'default' },
  { type: 'IP-CIDR', payload: '100.64.0.0/10', target: 'DIRECT', source: 'default' },
  { type: 'IP-CIDR6', payload: '::1/128', target: 'DIRECT', source: 'default' },
  { type: 'IP-CIDR6', payload: 'fc00::/7', target: 'DIRECT', source: 'default' },
  { type: 'IP-CIDR6', payload: 'fe80::/10', target: 'DIRECT', source: 'default' },
];

/**
 * One-click "CN direct" preset, inserted only when the operator asks for it
 * (ADR-0022). Deliberately NOT a default: the core's rules apply to EVERY
 * client of the mixed port, including ingress-proxy rows whose `egress` is
 * `proxy`, so a blanket domestic-bypass rule would silently leak traffic the
 * operator explicitly routed through the exit.
 *
 * Both rows need the geo databases; the download is an explicit console action
 * and the core refuses to start with these rows before the files exist.
 */
export const MIHOMO_CN_DIRECT_RULES: MihomoCustomRule[] = [
  { type: 'GEOSITE', payload: 'cn', target: 'DIRECT', source: 'preset' },
  { type: 'GEOIP', payload: 'CN', target: 'DIRECT', source: 'preset' },
];

/** Build a region-scoped direct rule preset for any ISO 3166-1 alpha-2 code.
 *  Mainland China (`CN`) also includes `GEOSITE,cn` for higher accuracy. */
export function buildRegionDirectRules(countryCode: string): MihomoCustomRule[] {
  const code = countryCode.trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(code)) return MIHOMO_LAN_DIRECT_RULES.map((rule) => ({ ...rule }));
  return [
    ...MIHOMO_LAN_DIRECT_RULES.map((rule) => ({ ...rule })),
    { type: 'GEOSITE', payload: 'private', target: 'DIRECT', source: 'preset' },
    ...(code === 'CN' ? [{ type: 'GEOSITE' as const, payload: 'cn', target: 'DIRECT', source: 'preset' }] : []),
    { type: 'GEOIP', payload: 'PRIVATE', target: 'DIRECT', source: 'preset' },
    { type: 'GEOIP', payload: code, target: 'DIRECT', source: 'preset' },
  ];
}

/** Regional blacklist preset (CN direct, unmatched via MATCH -> PROXY). */
export const MIHOMO_PRESET_BLACKLIST_RULES: MihomoCustomRule[] = buildRegionDirectRules('CN');

/** Classic Clash whitelist preset: explicit non-CN via PROXY, LAN + CN + unmatched direct. */
export const MIHOMO_PRESET_WHITELIST_RULES: MihomoCustomRule[] = [
  ...MIHOMO_LAN_DIRECT_RULES.map((rule) => ({ ...rule })),
  { type: 'GEOSITE', payload: 'private', target: 'DIRECT', source: 'preset' },
  { type: 'GEOSITE', payload: 'cn', target: 'DIRECT', source: 'preset' },
  { type: 'GEOSITE', payload: 'geolocation-!cn', target: 'PROXY', source: 'preset' },
  { type: 'GEOIP', payload: 'PRIVATE', target: 'DIRECT', source: 'preset' },
  { type: 'GEOIP', payload: 'CN', target: 'DIRECT', source: 'preset' },
];

const METACUBEX_MRS_BASE = 'https://raw.githubusercontent.com/MetaCubeX/meta-rules-dat/meta/geo';

/** Built-in catalog of MetaCubeX binary `.mrs` rule-sets for one-click install. */
export const MIHOMO_BUILTIN_RULE_PROVIDERS: readonly MihomoRuleProvider[] = [
  { id: 'geosite-private', name: 'Private Domains', behavior: 'domain', format: 'mrs', url: `${METACUBEX_MRS_BASE}/geosite/private.mrs` },
  { id: 'geosite-cn', name: 'CN Domains', behavior: 'domain', format: 'mrs', url: `${METACUBEX_MRS_BASE}/geosite/cn.mrs` },
  { id: 'geosite-geolocation-not-cn', name: 'Non-CN Domains', behavior: 'domain', format: 'mrs', url: `${METACUBEX_MRS_BASE}/geosite/geolocation-!cn.mrs` },
  { id: 'geosite-gfw', name: 'GFW Domains', behavior: 'domain', format: 'mrs', url: `${METACUBEX_MRS_BASE}/geosite/gfw.mrs` },
  { id: 'geoip-private', name: 'Private IPs', behavior: 'ipcidr', format: 'mrs', url: `${METACUBEX_MRS_BASE}/geoip/private.mrs` },
  { id: 'geoip-cn', name: 'CN IPs', behavior: 'ipcidr', format: 'mrs', url: `${METACUBEX_MRS_BASE}/geoip/cn.mrs` },
  { id: 'geosite-apple', name: 'Apple', behavior: 'domain', format: 'mrs', url: `${METACUBEX_MRS_BASE}/geosite/apple.mrs` },
  { id: 'geosite-microsoft', name: 'Microsoft', behavior: 'domain', format: 'mrs', url: `${METACUBEX_MRS_BASE}/geosite/microsoft.mrs` },
  { id: 'geosite-google', name: 'Google', behavior: 'domain', format: 'mrs', url: `${METACUBEX_MRS_BASE}/geosite/google.mrs` },
  { id: 'geosite-github', name: 'GitHub', behavior: 'domain', format: 'mrs', url: `${METACUBEX_MRS_BASE}/geosite/github.mrs` },
  { id: 'geosite-openai', name: 'OpenAI', behavior: 'domain', format: 'mrs', url: `${METACUBEX_MRS_BASE}/geosite/openai.mrs` },
  { id: 'geosite-anthropic', name: 'Anthropic', behavior: 'domain', format: 'mrs', url: `${METACUBEX_MRS_BASE}/geosite/anthropic.mrs` },
  { id: 'geosite-telegram', name: 'Telegram Domains', behavior: 'domain', format: 'mrs', url: `${METACUBEX_MRS_BASE}/geosite/telegram.mrs` },
  { id: 'geoip-telegram', name: 'Telegram IPs', behavior: 'ipcidr', format: 'mrs', url: `${METACUBEX_MRS_BASE}/geoip/telegram.mrs` },
  { id: 'geosite-steam', name: 'Steam', behavior: 'domain', format: 'mrs', url: `${METACUBEX_MRS_BASE}/geosite/steam.mrs` },
  { id: 'geosite-category-ads-all', name: 'Ads (All)', behavior: 'domain', format: 'mrs', url: `${METACUBEX_MRS_BASE}/geosite/category-ads-all.mrs` },
];

/**
 * Age at which the console marks the installed geo databases stale and
 * suggests a re-sync (ADR-0022). Advisory only: nothing refetches on its own
 * and a core with older data still starts — the operator's sync is the only
 * thing that moves the files.
 */
export const MIHOMO_GEO_STALE_DAYS = 30;

/**
 * TCP reachability probe budget for the console's add-node dialog (ms). This
 * is a connect() deadline, not a delay measurement: the node is not in the
 * running config yet, so the core cannot route through it.
 */
export const MIHOMO_NODE_PROBE_TIMEOUT_MS = 5000;

/**
 * Budget for one delay measurement through the core (ms), shared by the
 * console's per-node, batch and URL probes and by the controller client's own
 * default. It is the round-trip deadline AND the cut-off for calling a row
 * "timeout": mihomo answers a dead node with delay 0, so a measurement can
 * only be trusted when it finishes inside this budget.
 */
export const MIHOMO_DELAY_TIMEOUT_MS = 5000;

/** Headroom sidecar port (and base URL) when `compression.headroom.url` is unset. */
export const DEFAULT_HEADROOM_PORT = 8787;
export const DEFAULT_HEADROOM_URL = `http://127.0.0.1:${DEFAULT_HEADROOM_PORT}`;

/**
 * First port the local-model runner (backend/src/local/runner.ts) offers a
 * launched inference server; later concurrent runs increment until a free
 * port answers no listener. 4800 sits clear of the gateway (4000), the dev
 * stack (4700), the forward proxy (4555) and llama.cpp's own 8080 default.
 */
export const DEFAULT_LOCAL_RUN_PORT = 4800;

/** Wall-clock a local inference server may spend loading weights before the
 *  run is called `failed` — multi-GB GGUF loads from disk legitimately take
 *  minutes, so this is a hang guard, not a responsiveness budget. */
export const LOCAL_RUN_READY_TIMEOUT_MS = 10 * 60 * 1000;

/** Wall-clock an engine's post-start configuration step (`afterReady`) may take
 *  once its endpoint answers. It runs between "healthy" and "ready", inside
 *  the load window rather than after it: an engine that hangs here costs a log
 *  line and the run serves with the engine's own defaults. */
export const LOCAL_RUN_AFTER_READY_TIMEOUT_MS = 30_000;

/** Local run auto-restart budget: at most this many restarts inside the
 *  window before the run is declared failed (a crash-looping engine stops
 *  being restarted rather than being nursed forever). */
export const LOCAL_RUN_MAX_RESTARTS = 3;
export const LOCAL_RUN_RESTART_WINDOW_MS = 5 * 60 * 1000;

/** How often the console's runs poll may re-probe a row the boot sweep closed
 *  as `gateway-restarted` (its engine may still be loading; see the readopt
 *  window in backend/src/local/runner.ts). */
export const LOCAL_RUN_READOPT_INTERVAL_MS = 30_000;

/**
 * Ended local runs whose transcript (resident ring + `run-logs/<id>.json`
 * snapshot) is retained. A ring is bounded at 500 lines × 2000 chars, so this
 * caps the transcript side at a few MB of heap / tens of MB on disk however
 * many times engines are launched; the run RECORD is not counted (tiny, and
 * it is the console's history, cleared explicitly by prune / delete).
 */
export const LOCAL_RUN_LOG_KEEP_RUNS = 30;

/**
 * The context a launch resolves to when the model's header declares no trained
 * ceiling AND the engine owns ctx (so the gateway's ladder never runs). Every
 * engine-owned resolver (a maxContext default, the runner's fallback, the
 * plan preview's, the tuner's) reads THIS one value — four copies
 * of `32768` is exactly the drift twin AGENTS.md forbids, and the console's ctx
 * picker would climb past a ceiling no launch honours.
 */
export const LOCAL_DEFAULT_CTX = 32768;

/**
 * System RAM the launch gate leaves to the OS and everything else running
 * before it believes an engine's own resident plan fits (ADR-0055). The gate
 * compares the machine's TOTAL RAM with `plan + headroom` — a Windows
 * `freemem()` reading excludes reclaimable standby and would refuse a
 * configuration the same machine demonstrably runs, so the preflight uses the
 * robust fact and the free-RAM floor below watches the live window.
 */
export const LOCAL_HOST_RAM_HEADROOM_MB = 4096;

/** Free-RAM floor of the running-model guard (ADR-0055): a machine that stays
 *  below this for `LOCAL_HOST_RAM_GUARD_SAMPLES` consecutive beats is paging
 *  itself into a freeze, and the run that is loading is stopped before the OS
 *  becomes unusable. 1 GiB is the floor the OS and the gateway itself need. */
export const LOCAL_HOST_RAM_FLOOR_MB = 1024;
export const LOCAL_HOST_RAM_GUARD_SAMPLES = 2;
/** Beat of the guard while any run is starting/ready. Faster than the vendor's
 *  own multi-second allocation spike but slow enough that a transient cache
 *  flush never trips it (two consecutive samples ≈ 10 s below the floor). */
export const LOCAL_HOST_RAM_GUARD_TICK_MS = 5000;

/** Headroom call timeout when `compression.headroom.timeoutMs` is unset. */
export const DEFAULT_HEADROOM_TIMEOUT_MS = 3000;

/** Per-body capture cap when `requestCapture.maxBodyBytes` is unset (16 MB —
 * sized for a fully-loaded 2M-token context). This bounds what the ARCHIVE
 * stores, never what the gateway ACCEPTS — see GATEWAY_MAX_BODY_BYTES. */
export const DEFAULT_MAX_BODY_BYTES = 16_777_216;

/**
 * Field budget for the outbound OpenAI Responses `call_id` (`ir/adapters/openai-responses.ts`
 * `responsesCallId`). The value arriving here is NOT ours: a chat client owns
 * `tool_calls[].id`, and the cursor-gateway plugin's agent loop re-injects the id the
 * PREVIOUS upstream minted (its `tc.id`; plugins are a gitignored tree outside this
 * source, so it is a name to grep in `plugins/`, not a tracked path), so a cascade that
 * starts on a verbose provider and lands on a
 * Responses-compatible one replays an id the new upstream never issued. Such
 * upstreams field-validate this string and answer 400 — a breach is silent to
 * the client (it sees an opaque failure of its own agent loop) and unfixable
 * from the client side, because nothing about the payload is wrong.
 *
 * 64 is the strictest bound of that family we have evidence for. An id already inside
 * it AND inside the shared charset `[A-Za-z0-9_-]` leaves byte-identical (see the
 * projection invariant on
 * `responsesCallId`); an id outside either is replaced by a `sha256` digest that fits —
 * `call_` + 59 hex, so 236 bits and the shape consumers key on survives. Truncating
 * the ORIGINAL is deliberately not the fallback: ids sharing a prefix would merge
 * two tool results onto one call with no error on either path. That is also why this
 * number is a hard bound rather than something to raise: it is the strictest
 * outbound Responses shape OCR has evidence for, not an inconvenience to widen.
 */
export const RESPONSES_CALL_ID_MAX_LEN = 64;

/**
 * Field budget for a Responses ITEM id body — the `fc_` / `ctc_` prefix is added
 * in front of at most this many characters, so a digested item id is 48 hex + 3 = 51
 * in total (see `responsesToolItemId`). Declared
 * beside {@link RESPONSES_CALL_ID_MAX_LEN} because the two limits differ and one
 * adapter reads both: a correlation id may sit at the full 64, while an item id
 * must leave room for its item-type prefix. Where an id does not fit, the DIGEST
 * is what gets shortened (48 hex chars = 192 bits, no realistic collision) — never
 * the original string, which would merge two ids sharing a prefix.
 */
export const RESPONSES_TOOL_ITEM_ID_MAX_LEN = 48;

/**
 * Request-body admission cap for inference traffic, ONE value for BOTH transports:
 * the native Fastify routes (route `bodyLimit`) and the MITM/node-http transport
 * (`surfaces/transport-node-http.ts` reads it, `ingress-proxy/h2-forward.ts`
 * bounds its h2 preface buffer with it). 32 MiB — the value ADR-0008 documents
 * for the proxy, and the ceiling a 2M-token context plus base64 attachments
 * needs (an agent upload of several MB is normal traffic here, and the capture
 * plane is already sized for 16 MB bodies untruncated).
 *
 * WHY IT IS NOT `DEFAULT_MAX_BODY_BYTES`: that constant is the capture
 * truncation window and is operator-tunable (`requestCapture.maxBodyBytes`).
 * Wiring an admission gate to a storage cap means raising what the operator is
 * willing to RECORD silently changes what the gateway is willing to SERVE —
 * two independent policies that must never share a number.
 */
export const GATEWAY_MAX_BODY_BYTES = 32 * 1024 * 1024;

/**
 * Request-body admission cap for the ADMIN plane (console/API routes), applied as
 * the Fastify INSTANCE default in `server.ts` — that placement is the point:
 * Fastify's own instance default is 1 MiB, and a route that forgets to declare a
 * limit silently inherits it. `POST /api/admin/config/raw` is exactly such a
 * route: its body is the WHOLE `config.yaml` as a string, so an operator with a
 * large config got `413 "Payload Too Large"` from the framework, in an envelope the
 * console could not even name.
 *
 * 8 MiB, deliberately NOT `GATEWAY_MAX_BODY_BYTES`: a config, preset, rule set or
 * harness manifest is kilobytes-to-low-megabytes, and the ceiling a client can
 * push at the model plane has no business applying to the control plane. Keeping
 * the tiers separate is what makes the answer to "why did that request get 413?"
 * explainable. Bodies that really are big already declare their own cap per route
 * (`IMPORT_BODY_LIMIT_BYTES`, `PLUGIN_PACKAGE_MAX_BYTES`).
 */
export const ADMIN_MAX_BODY_BYTES = 8 * 1024 * 1024;

/**
 * Bounds for the operator-tunable admission caps (`client.bodyLimits`), enforced by
 * the config cleaner so a typo cannot turn the gateway into a memory sponge or
 * make it refuse traffic it can no longer serve.
 *
 * 64 KiB floor: below that even a modest chat request with a short system prompt is
 * rejected, so a smaller number is always a mistake rather than a policy.
 * 512 MiB ceiling: 16x the shipped inference default. The cap is what a request may
 * hold IN MEMORY while it is admitted, so the ceiling is a durability limit on the
 * gateway itself, not a statement about models; an operator who genuinely needs
 * more than this is describing a different product (streaming spooling), not a
 * config value.
 */
export const BODY_LIMIT_MIN_BYTES = 64 * 1024;
export const BODY_LIMIT_MAX_BYTES = 512 * 1024 * 1024;

/** Ingress-proxy hang protection: upstream socket timeout applied until
 * response headers arrive (blackholed-peer guard). */
export const INGRESS_PROXY_HANG_TIMEOUT_MS = 60_000;

/** Bound for every OS-proxy control command (`networksetup`, `gsettings`,
 * PowerShell registry calls, cold cleanup). A hung OS helper must fail the
 * operation instead of pinning the serialized proxy queue forever. */
export const OS_PROXY_CMD_TIMEOUT_MS = 15_000;

/**
 * INBOUND liveness bounds, declared once and SET EXPLICITLY on every listener the
 * gateway owns. Leaving them to the runtime is not a neutral choice: Node ships
 * `requestTimeout` 300s / `headersTimeout` 60s / `keepAliveTimeout` 5s, Bun ships
 * none of them, so the same slow or half-open client holds a socket forever on one
 * runtime and is reaped on the other. That is the same class of bug as the original
 * 413 — an invisible runtime default deciding gateway policy (here: which clients
 * get served) — so the values are named and SET, never inherited. They align with
 * Node's raw `http` defaults (requestTimeout 300s / headersTimeout 60s /
 * keepAliveTimeout 5s), but Fastify's own init defaults differ (requestTimeout 0,
 * headersTimeout 60s, keepAliveTimeout 72s) — so assigning them is an explicit
 * behavior change on BOTH runtimes, not a no-op on either.
 *
 * `REQUEST_BODY_IDLE_TIMEOUT_MS` is the bound the server-level timeouts cannot
 * express: `requestTimeout` measures the WHOLE request, so a client that trickles
 * one byte per minute never trips it on either runtime. This one is reset per chunk
 * in `readRequestBody`, so a stalled upload is refused with 408 while the ceiling
 * still guards the size axis.
 */
export const SERVER_REQUEST_TIMEOUT_MS = 5 * 60 * 1000;
export const SERVER_HEADERS_TIMEOUT_MS = 60_000;
export const SERVER_KEEP_ALIVE_TIMEOUT_MS = 5_000;
export const REQUEST_BODY_IDLE_TIMEOUT_MS = 60_000;

/** Ingress-proxy tunnel keepalive: TCP probe interval set on both sides of
 * every relayed connection (blind tunnels and `Upgrade:` relays). There is no
 * application-level idle timeout — a tunnel may legitimately carry a silent
 * protocol (IMAP IDLE) — so this is what reaps a peer that vanished without
 * FIN/RST. */
export const INGRESS_PROXY_KEEPALIVE_MS = 60_000;

/** Ingress-proxy admission-ledger sweep interval. The ledger is reconciled
 * against the sockets the runtime still reports as open, because an fd that the
 * runtime closed without emitting a socket event would otherwise pin an
 * admission slot forever and wedge the cap shut. */
export const INGRESS_PROXY_ADMISSION_SWEEP_MS = 10_000;

/** Silence after which an admitted socket counts as reclaimable WHEN the cap is
 * full. Never applied while the cap has headroom, so a legitimately quiet
 * tunnel (IMAP IDLE, a sparse websocket) is not timed out by policy. */
export const INGRESS_PROXY_STALE_TUNNEL_MS = 120_000;

/** A spliced tunnel that has relayed ZERO bytes in either direction for this
 * long is abandoned (the client opened it and vanished) and is closed on both
 * sides. A live tunnel speaks immediately (TLS ClientHello, an HTTP request), so
 * this never touches a working connection — it reaps the pairs that a silent
 * client abort would otherwise leave ESTABLISHED for the life of the process. */
export const INGRESS_PROXY_ABANDONED_TUNNEL_MS = 30_000;

/** Wall-clock ceiling on ONE proxied response relay (headers received → stream end).
 *
 * It exists because a client that dies mid-response is UNDETECTABLE on this
 * runtime: measured on Bun 1.3.14, when the client process is killed the MITM
 * inner connection receives no `req` 'aborted', no `res` 'close', no socket 'close' and
 * no write error — `res.socket` still reads `destroyed: false, readyState:
 * 'open'` minutes later, while the origin keeps streaming into a socket nobody
 * reads. The origin side therefore stays ESTABLISHED for the life of the
 * process (measured: one dead loopback pair per killed client, one pair per
 * tunnel overall). A cap is the only bound the transport can offer here, so it
 * is set far above any legitimate exchange (a long LLM stream is minutes) and
 * only ever closes a connection that has already outlived it. */
export const INGRESS_PROXY_MAX_EXCHANGE_MS = 3_600_000;

/**
 * Backoff for a FAILED inbound-proxy start whose cause is a busy or refused
 * bind (ADR-0060 revision 2026-12-19). The early steps cover a port that is
 * still draining — a watcher restart, a previous gateway releasing its
 * listeners — and the steady beat then watches for as long as the config says
 * the proxy should run: the holder may exit at any time (a second OCR
 * instance, another program), and a bounded budget would give up before it
 * does. Every beat probes the two ports first and creates nothing while one is
 * still taken, so an unbounded watch costs two refused binds a minute. A
 * config-class failure is never retried on a timer: nothing but a save changes
 * its cause, and the save reconciles.
 */
export const INGRESS_PROXY_START_RETRY_DELAYS_MS: readonly number[] = [1_000, 2_000, 5_000, 10_000, 30_000];
export const INGRESS_PROXY_START_RETRY_STEADY_MS = 60_000;

/**
 * Ceiling on ONE "who is listening on this local port" lookup
 * (`utils/port-holder.ts`). It spawns PowerShell on Windows and `lsof`
 * elsewhere, and both are process creations that routinely take seconds on a
 * cold start — the callers run on boot, stop and start-failure paths, so a
 * hung tool must never stall them.
 */
export const PORT_HOLDER_LOOKUP_TIMEOUT_MS = 10_000;

/**
 * Routing judge timeout when `judge.timeoutMs` is unset. It is the WHOLE
 * candidate chain's deadline, not a per-model wait (ADR-0001 §4): a slow
 * candidate burns shared budget, so the chain can only cost what a single
 * model already could.
 */
export const DEFAULT_JUDGE_TIMEOUT_MS = 5000;

/**
 * Remaining budget below which the routing judge stops trying further
 * candidates (ADR-0001 §4). A dial that cannot answer inside this window is
 * guaranteed to be abandoned at the deadline — it would spend upstream tokens
 * for an outcome nobody consumes, and the outer request is already waiting.
 */
export const JUDGE_MIN_ATTEMPT_MS = 1000;

/**
 * Judge adoption floor when `judge.adoptThreshold` is unset: a judge answer
 * below this confidence is traced but never served (ADR-0001 §2b).
 */
export const DEFAULT_JUDGE_ADOPT_THRESHOLD = 0.65;

/**
 * Lowest thinking level the routing judge may assign when
 * `judge.effortDecision` is on (ADR-0011). A client-explicit ask is never
 * overridden at all; this floor only bounds the model's OWN choice, so a
 * judge mistake can never silently strip thinking from a turn.
 */
export const DEFAULT_JUDGE_EFFORT_FLOOR: ReasoningEffort = 'low';

/**
 * Capability-matching policy when a model does not declare the requested
 * thinking level (ADR-0011). `down` keeps the ask a ceiling — the historical
 * degraded-or-equal contract; `up` takes the nearest declared rung above the
 * ask (falling back below only when nothing sits above); `nearest` takes the
 * smallest absolute rank distance, tie to the lower rung. An explicit `none`
 * is never raised.
 */
export const DEFAULT_ROUTING_EFFORT_FALLBACK: EffortFallback = 'down';

export const DEFAULT_ROUTING_CAPABILITY_PIN_SWITCH: CapabilityPinSwitchPolicy = 'confirm';

export const DEFAULT_ROUTING_CAPABILITY_MEDIA_FALLBACK: CapabilityMediaFallbackPolicy = 'placeholder';

/**
 * Criteria variant the routing judge's tier question reads (ADR-0001 §4a).
 * `auto` resolves per request from the client family and the request shape, so
 * a gateway with no opinion serves the neutral `balanced` ladder rather than
 * guessing a work kind. It selects judge TEXT only — never a tier.
 */
export const DEFAULT_ROUTING_WORK_PROFILE: WorkProfile = 'auto';

/** Native System One decision passthrough timeout when `provider.timeoutMs` is unset. */
export const DEFAULT_SYSTEMONE_NATIVE_TIMEOUT_MS = 120_000;

/**
 * Candidate ceiling for the `POST /v1/systemone` chain (ADR-0008 §7). A tier
 * alias can stand for forty-odd pool members and one converted decision dial may
 * run minutes, so an unbounded walk would hunt a decision for hours on a client
 * that wanted an answer. Past the fourth candidate nothing is being rescued.
 */
export const SYSTEMONE_MAX_ATTEMPTS = 4;

/**
 * Whole-chain budget for the decision surface when `systemone.timeoutMs` is unset.
 * The gateway's own inbound request bound is the honest number: a chain longer
 * than that is one the client socket would not have survived anyway, so the
 * default neither adds a hang nor cuts a dial that could still answer.
 */
export const DEFAULT_SYSTEMONE_CHAIN_TIMEOUT_MS = SERVER_REQUEST_TIMEOUT_MS;

/** Floor for `systemone.timeoutMs`: a budget under half a second cannot carry one
 *  decision dial, so a typo'd single digit is read as the floor, not as abort. */
export const SYSTEMONE_CHAIN_TIMEOUT_MIN_MS = 250;

/** Ceiling for `systemone.timeoutMs`: past fifteen minutes a chain is a hang. */
export const SYSTEMONE_CHAIN_TIMEOUT_MAX_MS = 15 * 60 * 1000;

/**
 * Extra room the console's System One probe adds on top of the chain budget it is
 * probing: the surface answers its own verdict AT that deadline, and the probe is a
 * loopback HTTP call that still has to read the answer. A bigger grace is the probe
 * inventing a second, shorter deadline for a walk it does not own.
 */
export const SYSTEMONE_PROBE_GRACE_MS = 5_000;

/** Console decider-call hard deadline (smart assign, combo regrouping)
 *  — a dead upstream must never hang an admin request. */
export const CONSOLE_DECIDER_TIMEOUT_MS = 60_000;

/** Reserved `@ocr-*` directive namespace when `directives.prefix` is unset. */
export const DEFAULT_DIRECTIVE_PREFIX = '@ocr-';

/** Route-entries LRU capacity when `routeEntries.maxEntries` is unset. */
export const DEFAULT_ROUTE_ENTRIES_MAX = 5000;

/** Capture-replay one-shot upstream hard deadline — streaming thinking
 *  models legitimately run minutes; 30s aborted healthy generations. */
export const DEFAULT_REPLAY_TIMEOUT_MS = 300_000;

/** Upper bound for a per-credential spread weight (integers >= 1; absence = 1).
 *  Weights only shape the NEW-session hash spread — they never touch the
 *  ratchet, failover order, or the sync boundary. */
export const CREDENTIAL_WEIGHT_MAX = 100;

/** Plugin package (.zip) upload cap — route bodyLimit and the handler's
 *  413 check both read this so they can never desync. */
export const PLUGIN_PACKAGE_MAX_BYTES = 64 * 1024 * 1024;

/** `ClientGatewayHost.fetchUpstream`: one buffered plugin-initiated reply. The
 * size cap bounds memory, and the timeout is a TOTAL deadline across dial,
 * headers and body (an idle timer is defeated by a trickling origin). */
export const UPSTREAM_FETCH_MAX_BYTES = 8 * 1024 * 1024;
export const UPSTREAM_FETCH_TIMEOUT_MS = 30_000;

/**
 * Operator-uploaded provider-logo cap (`<ocrHome>/provider-logos/`). A logo
 * is an icon — the same judgment as the catalog fetch cap — so 1 MiB covers
 * every real mark and refuses a wrong payload before it lands on disk.
 * Declared as the upload route's own bodyLimit: the framework refuses an
 * oversized payload before buffering it, and the guard's `Expect: 100-continue`
 * answer reads that registration so it refuses from the headers alone.
 */
export const PROVIDER_LOGO_MAX_BYTES = 1024 * 1024;

/**
 * Environment-archive zip caps (ADR-0007 §6). The per-entry number is the
 * zip-bomb defense — checked against the central directory BEFORE inflation —
 * so it is never raised to fit a payload. Nothing else derives from it: the
 * judge decision dataset left the payload set (ADR-0001 §5) and carries its
 * own corpus ceiling, so a large training corpus can never make a book-set
 * un-importable.
 */
export const ZIP_MAX_ENTRY_BYTES = 32 * 1024 * 1024;
/** Total decompressed budget across all entries (2× the 64 MB compressed body limit). */
export const ZIP_MAX_TOTAL_BYTES = 128 * 1024 * 1024;

/** Cap on the OFFICIAL plugin registry document (ADR-0037 §12). A registry is a
 *  list of `owner/repo` strings plus comments — kilobytes in practice — so the
 *  cap is generous enough for a heavily commented list and small enough that a
 *  broken upstream cannot stream unbounded bytes into the OCR home. */
export const PLUGIN_REGISTRY_MAX_BYTES = 1024 * 1024;

/**
 * Wall-clock bound on ONE plugin `environment()` call (ADR-0042).
 *
 * The engine owns the timeouts and the caching because a plugin must not have
 * to re-invent them: eight packages would otherwise agree today and drift into
 * eight different numbers. Five seconds is the same bound `probeClientVersion`
 * already gives a `--version` spawn — an environment probe may only look at
 * local facts (a file, a command banner), never dial a network or start a
 * daemon, so anything slower is a bug in the package, not a slow machine.
 */
export const PLUGIN_ENVIRONMENT_PROBE_TIMEOUT_MS = 5_000;

/**
 * How long one plugin's environment report is served before the next read
 * re-runs `environment()`, stale-while-revalidate (ADR-0042).
 *
 * Same shape and the same reasoning as `versionProbeCache`'s 10-minute window:
 * installing a CLI out of band must not leave a red badge on screen forever,
 * and the answer is cheap enough that a short TTL is affordable.
 */
export const PLUGIN_ENVIRONMENT_TTL_MS = 10 * 60 * 1000;

/**
 * How long an engine model catalog snapshot is served before the next console
 * read re-runs the engine's `catalogRefresh()`, stale-while-revalidate
 * (ADR-0056). Thirty minutes: an engine's upstream sources publish new sizes
 * over days, so a shorter window would only spend Hub requests re-learning an
 * unchanged list, while a console refresh forces a pass at any moment.
 */
export const ENGINE_CATALOG_TTL_MS = 30 * 60 * 1000;

/**
 * Wall-clock bound on ONE engine `catalogRefresh()` pass (ADR-0056). A refresh
 * dials the engine's declared Hub sources — unlike the ADR-0042 environment
 * probe, which may only read local facts — so it gets a longer, still ONE,
 * deadline the engine owns. A timed-out pass answers a failure; the previous
 * snapshot keeps serving.
 */
export const ENGINE_CATALOG_REFRESH_TIMEOUT_MS = 45_000;

/** The retry window after a FAILED catalog refresh: an offline box must not
 *  re-dial on every console read, yet must recover long before the TTL. */
export const ENGINE_CATALOG_RETRY_MS = 5 * 60 * 1000;

/**
 * How long a completed registry sync's answer is reused before the next read
 * re-fetches it (ADR-0037 §12).
 *
 * SIX HOURS, not the card cache's thirty minutes: a registry lists WHICH
 * repositories exist, which moves over weeks, while what those repositories
 * currently publish moves over days. A shorter window would spend the gateway's
 * GitHub budget re-learning an unchanged list; the console's Refresh forces a
 * pull at any moment, and the background tick re-reads on its own interval, so
 * nothing is silently old.
 */
export const DEFAULT_REGISTRY_SYNC_INTERVAL_MS = 6 * 60 * 60 * 1000;

/** The retry window after a FAILED pull — an offline box must not re-dial on
 *  every console read, yet must recover faster than six hours. */
export const REGISTRY_SYNC_RETRY_MS = 15 * 60 * 1000;

/**
 * Remote CATALOG sources (`catalog.sources`): the auto-sync period, its console
 * floor, the per-source fetch ceiling and the retry window after a degraded pass.
 * The period is ALSO the per-source cache freshness window, and
 * `repository.ts:syncRemote` is the ONE place both are read: every configured source
 * is dialed there, so a normalizer module never carries its own copy of the window.
 */
export const DEFAULT_CATALOG_SYNC_INTERVAL_MS = 24 * 3600_000;

/** Floor for `catalog.syncIntervalMs`: a pass re-dials every enabled source and the
 *  baseline payload is multi-MB, so a sub-minute ladder is always a typo. */
export const CATALOG_SYNC_INTERVAL_MIN_MS = 60_000;

/** Per-source fetch ceiling. Boot AWAITS the first revalidation, so a blackholed
 *  origin must not stall startup — the pass degrades to the stale cache instead. */
export const CATALOG_FETCH_TIMEOUT_MS = 15_000;

/** Retry window after a pass that left a source on stale cache or on nothing at all
 *  — the same shape as `REGISTRY_SYNC_RETRY_MS` for the same reason: one transient
 *  blip must not age the model catalog for a whole period. Capped by the configured
 *  period, so a short user setting is never lengthened (`repository.scheduleTick`). */
export const CATALOG_SYNC_RETRY_MS = 15 * 60_000;

/**
 * Follow-catalog auto-resync debounce (event-driven, not a poll).
 * Key-policy edits coalesce quickly; pool rebuilds (catalog auto-pull storms)
 * wait longer so one rewrite covers a burst of defs/credential mutations.
 */
export const FOLLOW_CATALOG_KEY_DEBOUNCE_MS = 300;
export const FOLLOW_CATALOG_POOL_DEBOUNCE_MS = 2_000;

/** Default for `client.autoResyncFollowCatalogs` — lazy-operator default ON. */
export const DEFAULT_AUTO_RESYNC_FOLLOW_CATALOGS = true;

/**
 * Client context-window override older console builds stamped for an untouched
 * picker (256K default); normalized to `AUTO_CONTEXT_WINDOW` on read/replay
 * (ADR-0041). Mirror: frontend/src/lib/defaults.ts.
 */
export const PREVIOUS_CLIENT_CONTEXT_WINDOW_DEFAULT = 262_144;


/**
 * Anonymous public GitHub mirror sources (ADR-0048). Declared once because the
 * config validator, the fetch wrapper and the resumable asset downloader all
 * shape the same behaviour:
 *
 * - at most 8 mirrors (each costs a socket in a race and one fallback slot);
 * - a small request may race only after this many bytes arrived (256 KiB is
 *   enough for a version resolver to answer and small enough that one losing
 *   socket per mirror is bounded);
 * - an 8 s race deadline chooses the source with the most bytes instead of
 *   letting one trickling mirror hold the install forever;
 * - a mirror below 32 KiB/s sustained for 60 s is treated as stalled (the
 *   origin NEVER aborts on low throughput: being slow is not being wrong);
 * - transport/5xx failures demote a source for 10 minutes, 403/408/429 for
 *   one minute; 401/404/410 are about the RESOURCE, not the source, and
 *   demote nothing;
 * - a clone-URL capability probe is cached for 10 minutes, served stale for
 *   30 minutes while one background probe refreshes it.
 */
export const GITHUB_MIRRORS_MAX = 8;
export const GITHUB_RACE_BYTES = 262_144;
export const GITHUB_RACE_DEADLINE_MS = 8_000;
export const GITHUB_LOW_THROUGHPUT_BYTES_PER_SEC = 32 * 1024;
export const GITHUB_LOW_THROUGHPUT_WINDOW_MS = 60_000;
export const GITHUB_TRANSPORT_DEMOTE_MS = 10 * 60_000;
export const GITHUB_RATE_LIMIT_DEMOTE_MS = 60_000;
export const GITHUB_CLONE_CAPABILITY_TTL_MS = 10 * 60_000;
export const GITHUB_CLONE_CAPABILITY_STALE_MS = 30 * 60_000;
export const GITHUB_CLONE_PROBE_TIMEOUT_MS = 8_000;

/**
 * Chain-state stores (`ops.responsesChain` + `ops.nativeChain`), sized for a
 * gateway carrying 100–256+ concurrent agent sessions (ADR-0062 §8, §10):
 *
 * - `responsesChain`: authoritative `previous_response_id` tree. Losing a node
 *   is a hard 404 (`previous_response_not_found`), so all 256 active chains stay
 *   pinned in memory (bounded by `maxMemoryMB`), and the 4 GiB disk log evicts
 *   whole idle sessions only (24 h active-session protection, 1.5× hard cap).
 * - `nativeChain`: authoritative cross-protocol opaque-state snapshot for
 *   stateless clients. 512 session headers stay resident while loaded node
 *   payloads are bounded by `maxMemoryMB` (cold scopes unload their node arrays
 *   without dropping session CAS revisions), and the disk directory is bounded
 *   by both `maxDiskSessions` and `maxTotalMB`.
 */
export const DEFAULT_RESPONSES_CHAIN_RETENTION_DAYS = 7;
export const DEFAULT_RESPONSES_CHAIN_MAX_TOTAL_MB = 4096;
export const DEFAULT_RESPONSES_CHAIN_MAX_MEMORY_MB = 256;
export const DEFAULT_RESPONSES_CHAIN_MAX_PINNED_CHAINS = 256;

export const DEFAULT_NATIVE_CHAIN_TTL_DAYS = 7;
export const DEFAULT_NATIVE_CHAIN_MAX_TOTAL_MB = 4096;
export const DEFAULT_NATIVE_CHAIN_MAX_MEMORY_MB = 512;
export const DEFAULT_NATIVE_CHAIN_MEMORY_SESSIONS = 512;
export const DEFAULT_NATIVE_CHAIN_MAX_DISK_SESSIONS = 4096;
export const DEFAULT_NATIVE_CHAIN_MAX_SESSION_MB = 64;
export const DEFAULT_NATIVE_CHAIN_MAX_SCOPE_MB = 32;
export const DEFAULT_NATIVE_CHAIN_MAX_NODE_MB = 4;
export const DEFAULT_NATIVE_CHAIN_MAX_SCOPE_NODES = 2048;

/**
 * Fixed price labels of the auto tier policy (ADR-0003 §2). `free` = input
 * AND output rates both declared as 0; `unknown` = no complete, valid price.
 * Neither is editable or listed in `tiers.priceLabels`.
 */
export const PRICE_LABEL_FREE = 'free';
export const PRICE_LABEL_UNKNOWN = 'unknown';

/**
 * Factory price-range labels (USD per 1M tokens, inclusive bounds), cheapest
 * first; the last one is the open top range. Calibrated to current market
 * pricing: the low band sits near the median declared rate ($0.3/$1.2) so
 * budget/fast models land in `economy`, while cheaper flagship-class models
 * such as DeepSeek V4 Pro ($0.66/$1.98) land in `standard`; the mid band is
 * the 90th percentile ($3/$15) and `flagship` is the open top. Used when
 * `tiers.priceLabels` is absent. Mirrored in frontend/src/lib/defaults.ts.
 */
export const DEFAULT_PRICE_LABELS: readonly PriceLabel[] = [
  { id: 'economy', maxInput: 0.3, maxOutput: 1.2 },
  { id: 'standard', maxInput: 3, maxOutput: 15 },
  { id: 'flagship' },
];

/**
 * Factory rung ↔ label admission for auto rungs; list order is the rung's
 * chain preference. Used when `tiers.<tier>.autoPriceLabels` is absent.
 * Free models stay lite-only: they are usually rate-limited and must not
 * carry the default plus traffic. Mirrored in frontend/src/lib/defaults.ts.
 */
export const DEFAULT_TIER_PRICE_LABELS: Readonly<Record<TierLevel, readonly string[]>> = {
  lite: ['economy', 'free'],
  plus: ['economy', 'standard'],
  pro: ['standard', 'flagship', 'unknown'],
  ultra: ['flagship', 'standard', 'unknown'],
};
