/**
 * Frontend mirrors of backend runtime defaults (backend/src/config/defaults.ts).
 * The console has no bootstrap-time config before the first `/api/config`
 * round-trip, so these fallbacks exist for empty-config rendering. When a
 * backend default changes, update the mirror here in the same commit.
 */
import type { WorkProfile } from './api';

/**
 * The quota identity of a provider's OWN login on the quota page. Mirrors backend
 * `quota/cli-login.ts#CLI_LOGIN_QUOTA_PREFIX`. A literal here would be a drift twin:
 * the row would silently stop being labelled the moment the backend spelling moved.
 */
export const CLI_LOGIN_QUOTA_PREFIX = 'cli-login';

/** `requestCapture.maxBodyBytes` backend default (16 MB per body). */
export const DEFAULT_MAX_BODY_BYTES = 16_777_216;

/** UTF-8 bytes per token for prompt-size estimates. Mirrors backend
 *  `PROMPT_BYTES_PER_TOKEN` (backend/src/config/defaults.ts). */
export const PROMPT_BYTES_PER_TOKEN = 3.6;

/** `ingressProxy.port` backend default. */
export const DEFAULT_INGRESS_PROXY_PORT = 4555;
/** Mirrors backend `DEFAULT_INGRESS_PROXY_SOCKS_PORT` (backend/src/config/defaults.ts). */
export const DEFAULT_INGRESS_PROXY_SOCKS_PORT = 4556;

/** `ingressProxy.host` backend default (loopback only). */
export const DEFAULT_INGRESS_PROXY_HOST = '127.0.0.1';

/** `ingressProxy.maxConnections` backend default (concurrent proxied exchanges).
 *  Mirrors backend `DEFAULT_INGRESS_PROXY_MAX_CONNECTIONS` (backend/src/config/defaults.ts). */
export const DEFAULT_INGRESS_PROXY_MAX_CONNECTIONS = 512;

/** `ingressProxy.accessLog.persistDays` backend default (day-file retention). */
export const DEFAULT_PROXY_ACCESS_LOG_PERSIST_DAYS = 7;

/** Plugin activity log day-file retention — mirrors backend
 *  `DEFAULT_PLUGIN_ACTIVITY_RETENTION_DAYS`. */
export const DEFAULT_PLUGIN_ACTIVITY_RETENTION_DAYS = 14;

/** Proxy core log ring capacity — mirrors backend `MIHOMO_LOG_RING_CAPACITY`
 *  (backend/src/utils/event-ring.ts). The console caps its merged incremental
 *  tail at the same number so it never renders more than the ring holds. */
export const MIHOMO_LOG_RING_CAPACITY = 500;

/** Proxy core DNS lookup ring capacity — mirrors backend `MIHOMO_DNS_LOG_RING_CAPACITY`. */
export const MIHOMO_DNS_LOG_RING_CAPACITY = 1000;

/** Prefilled domain in the DNS test dialog: a reachable name whose answer reveals
 *  whether resolution really went through the outbound instead of a leaky local path. */
export const DEFAULT_DNS_TEST_DOMAIN = 'www.google.com';

/** `ingressProxy.accessLog.bodyBytes` backend default (per-side inline cap, 1 MiB). */
export const DEFAULT_PROXY_ACCESS_LOG_BODY_BYTES = 1_048_576;

/** Traffic feed drawers render at most this many bytes of a token-addressed
 *  body — mirrors backend `DEFAULT_TRAFFIC_BODY_PREVIEW_BYTES`
 *  (backend/src/config/defaults.ts, 1 MiB). The backend's DISSECTOR window is
 *  a separate number (`DEFAULT_TRAFFIC_DISSECT_WINDOW_BYTES`, 256 KiB) and
 *  allocates only `min(fileSize, window)` per side, so it is a ceiling rather
 *  than a fixed per-row cost. Update both copies in the same commit. */
export const DEFAULT_TRAFFIC_BODY_PREVIEW_BYTES = 1_048_576;
/** `persistDays` clamp bounds — mirrors backend
 *  `PROXY_ACCESS_LOG_PERSIST_DAYS_MIN/MAX` (backend/src/config/defaults.ts). */
export const PROXY_ACCESS_LOG_PERSIST_DAYS_MIN = 1;
export const PROXY_ACCESS_LOG_PERSIST_DAYS_MAX = 365;

/** `compression.headroom.url` backend default (loopback-only sidecar). */
export const DEFAULT_HEADROOM_URL = 'http://127.0.0.1:8787';

/** First port the local-model runner offers a launched engine — mirrors
 *  backend `DEFAULT_LOCAL_RUN_PORT` (backend/src/config/defaults.ts). */
export const DEFAULT_LOCAL_RUN_PORT = 4800;

/** Context ladder the local-run ctx picker shows before the first plan
 *  response arrives — mirrors backend `CTX_LADDER` (backend/src/local/plan.ts).
 *  Once a plan lands, `LocalPlanResponse.ctxLadder` is the source and this
 *  copy is never read again. Update both copies in the same commit. */
export const LOCAL_CTX_LADDER = [8192, 16384, 32768, 65536, 131072] as const;

/** Virtual-model declared context windows — mirrors backend `VIRTUAL_CONTEXT_WINDOWS`
 *  (`backend/src/providers/virtual-meta.ts`, ADR-0041). Update both copies in the
 *  same commit; client-setup pickers read this instead of re-typing the numbers. */
export const VIRTUAL_CONTEXT_WINDOWS = {
  lite: 128_000,
  plus: 200_000,
  pro: 400_000,
  ultra: 1_000_000,
} as const;

/** Client setup's default context-window override when the operator has not picked
 *  one: the plus rung (200K), matching `auto`'s declared window (ADR-0041). Shared
 *  by the roster picker and the setup payload so the two cannot drift. */
export const DEFAULT_CLIENT_CONTEXT_WINDOW = VIRTUAL_CONTEXT_WINDOWS.plus;

/** Context-window value older console builds sent for the untouched picker
 *  (`256K (default)`); normalized to the current default on read so it does not
 *  masquerade as an explicit override (ADR-0041). Mirrors backend
 *  `PREVIOUS_CLIENT_CONTEXT_WINDOW_DEFAULT` (backend/src/config/defaults.ts). */
export const PREVIOUS_CLIENT_CONTEXT_WINDOW_DEFAULT = 262_144;

/** Live poll cadence of the run board — mirrors backend `MACHINE_TICK_MS`
 *  (backend/src/local/machine-stats.ts), which samples the host on this beat
 *  precisely so a reading is never older than one refresh. A board that polled
 *  slower would show a host figure the sampler no longer matches. */
export const LOCAL_MONITOR_POLL_MS = 2000;

/** `proxy.mihomo.mixedPort` backend default (ADR-0022). */
export const DEFAULT_MIHOMO_MIXED_PORT = 7890;

/** `proxy.mihomo.controllerPort` backend default. */
export const DEFAULT_MIHOMO_CONTROLLER_PORT = 9090;

/** `proxy.mihomo.selectedGroup` backend default. */
export const DEFAULT_MIHOMO_GROUP = 'PROXY';

/** Subscription refresh interval (seconds) when unset. */
export const DEFAULT_MIHOMO_SUB_INTERVAL_SEC = 3600;

/**
 * `proxy.mihomo.groupInterval` backend default (seconds, automatic groups).
 * The interval is the failure-detection window, so it ships at one minute
 * instead of mihomo's five.
 */
export const DEFAULT_MIHOMO_GROUP_INTERVAL_SEC = 60;

/** Backend bounds for `proxy.mihomo.groupInterval` (seconds). */
export const MIHOMO_GROUP_INTERVAL_MIN_SEC = 30;
export const MIHOMO_GROUP_INTERVAL_MAX_SEC = 86400;


/** `proxy.mihomo.groupTolerance` backend default and upper bound (ms,
 *  `url-test` only). */
export const DEFAULT_MIHOMO_GROUP_TOLERANCE_MS = 50;
export const MIHOMO_GROUP_TOLERANCE_MAX_MS = 5000;

/** Backend cap on operator-authored proxy groups (`proxy.mihomo.groups`). */
export const MIHOMO_GROUPS_MAX = 32;

/** `proxy.mihomo.testUrl` backend default (mihomo's 204 health-check URL). */
export const DEFAULT_MIHOMO_TEST_URL = 'https://www.gstatic.com/generate_204';

/** `proxy.mihomo.dns.nameservers` backend default — encrypted DoH endpoints
 *  addressed by IP literal and dialed through the outbound group. */
export const DEFAULT_MIHOMO_DNS_NAMESERVERS = [
  'https://1.1.1.1/dns-query',
  'https://8.8.8.8/dns-query',
];

/** `proxy.mihomo.dns.directNameservers` backend default — region-neutral direct
 *  resolver when DNS split mode is enabled. */
export const DEFAULT_MIHOMO_DNS_DIRECT_NAMESERVERS = ['system'];

/** Optional encrypted Mainland China DoH resolvers offered as a regional
 *  preset for `dns.directNameservers` (mirrors the backend constant). */
export const MIHOMO_CN_DNS_DIRECT_NAMESERVERS = [
  'https://223.5.5.5/dns-query',
  'https://1.12.12.12/dns-query',
];

/** Cap on operator-configured rule-set providers (mirrors the backend cap). */
export const MIHOMO_RULE_PROVIDERS_MAX = 64;

/** `directives.prefix` backend default (`@ocr-*` reserved namespace). */
export const DEFAULT_DIRECTIVE_PREFIX = '@ocr-';

/**
 * Mirror of `DEFAULT_CATALOG_SYNC_INTERVAL_MS` in `backend/src/config/defaults.ts`
 * (the `catalog.sources` auto-sync period, which is ALSO the per-source cache
 * freshness window). Update this copy in the same commit as the backend value.
 */
export const DEFAULT_CATALOG_SYNC_INTERVAL_MS = 24 * 3600_000;

/** `client.autoResyncFollowCatalogs` backend default (event-driven follow catalog rewrite). */
export const DEFAULT_AUTO_RESYNC_FOLLOW_CATALOGS = true;

/** Packaged gateway port — mirrors backend `DEFAULT_GATEWAY_PORT`
 *  (backend/src/config/defaults.ts), which in turn matches `OCR_DEFAULT_PORT`
 *  (backend/src/cli/clients/base.ts). Last-resort fallback for console
 *  snippets when neither the status poll nor the page origin can report the
 *  real listening port (config.yaml `port` is the source of truth). */
export const DEFAULT_GATEWAY_PORT = 4000;

/** `bun run dev` listen port — mirrors backend `DEFAULT_DEV_PORT`. The Vite
 *  proxy falls back to this when `PORT` is absent (running the frontend alone),
 *  so the console never proxies to a port the dev backend does not own.
 *  Update both copies in the same commit. */
export const DEFAULT_DEV_PORT = 4700;

/** Console port for the Vite dev server (`bun run dev`) — mirrors backend
 *  `DEFAULT_DEV_CONSOLE_PORT`. Bound with `strictPort`, so a busy port aborts
 *  the dev stack instead of silently serving the console on 5174 while the
 *  launcher's banner still says 5173. Update both copies in the same commit. */
export const DEFAULT_DEV_CONSOLE_PORT = 5173;

/** `circuitBreaker.activeProbing.intervalMs` backend default — mirrors backend
 *  `DEFAULT_PROBE_INTERVAL_MS` (backend/src/utils/probe-interval.ts, shared by
 *  the health prober and the quota prober). */
export const DEFAULT_PROBE_INTERVAL_MS = 60_000;

/** Longest rate-limit Retry-After wait the in-place retry path may sleep out — mirrors
 *  backend `DEFAULT_MAX_RATE_LIMIT_WAIT_MS` (backend/src/resilience/circuit-breaker.ts).
 *  The breaker's hard/counted boundary borrows it (trip.rateLimit.hardTripAboveMs). */
export const DEFAULT_MAX_RATE_LIMIT_WAIT_MS = 30_000;

/** Floor of any Retry-After-derived rate-limit cooldown — mirrors backend
 *  `RATE_LIMIT_MIN_COOLDOWN_MS` (backend/src/resilience/circuit-breaker.ts). */
export const RATE_LIMIT_MIN_COOLDOWN_MS = 1000;

/** Cap of the no-Retry-After rate-limit counted floor — mirrors backend
 *  `RATE_LIMIT_NO_RETRY_AFTER_CAP_MS` (backend/src/resilience/circuit-breaker.ts).
 *  The effective floor is `min(this, initialCooldownMs)`. */
export const RATE_LIMIT_NO_RETRY_AFTER_CAP_MS = 60_000;

/** Plain-429 escalation defaults (`circuitBreaker.rules.trip.rateLimit.escalate`) —
 *  mirror backend `RATE_LIMIT_ESCALATION_DISTINCT_MODELS` / `_WINDOW_MS` / `_COOLDOWN_MS`
 *  (backend/src/resilience/circuit-breaker.ts). Distinct models of ONE credential
 *  throttled inside the window widen the trip to the whole credential row. */
export const RATE_LIMIT_ESCALATION_DISTINCT_MODELS = 3;
export const RATE_LIMIT_ESCALATION_WINDOW_MS = 120_000;
export const RATE_LIMIT_ESCALATION_COOLDOWN_MS = 60_000;

/** Upper bound for a per-credential spread weight — mirrors backend
 *  `CREDENTIAL_WEIGHT_MAX` (backend/src/config/defaults.ts). Integers >= 1;
 *  absence = 1. Weights only shape the NEW-session hash spread. */
export const CREDENTIAL_WEIGHT_MAX = 100;

/** DSH profile-name rule — mirrors backend `DSH_PROFILE_NAME`
 *  (backend/src/harness/host/adapters/dsh.ts, applied by `dshProfileError`). The backend stays
 *  authoritative; this copy exists only so the console's "Custom…" field can refuse a name the
 *  vendor CLI would reject, instead of sending the install and showing its error. Update both in
 *  the same commit. */
export const DSH_PROFILE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** Buffered provider timeout (ms) — mirrors backend `DEFAULT_PROVIDER_TIMEOUT_MS`
 *  (backend/src/config/defaults.ts). Update both in the same commit. */
export const DEFAULT_PROVIDER_TIMEOUT_MS = 30 * 60 * 1000;

/** Streamed idle watchdog timeout (ms) — mirrors backend `DEFAULT_STREAM_IDLE_TIMEOUT_MS`
 *  (backend/src/config/defaults.ts). Update both in the same commit. */
export const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 300_000;

/** The core-injected outbound-egress switch — mirrors backend
 *  `PLUGIN_EGRESS_CONFIG_KEY` / `PLUGIN_EGRESS_VALUES`
 *  (backend/src/plugins/manifest.ts). Its wording is CONSOLE chrome, not package
 *  content, so the drawer translates it from the i18n tables and therefore has
 *  to recognize the field by key and value set. Update both in the same commit;
 *  `ingress-proxy-console-vocabulary-parity.test.ts` pins the two lists. */
export const PLUGIN_EGRESS_CONFIG_KEY = 'egress';
export const PLUGIN_EGRESS_VALUES = ['inherit', 'proxy', 'direct'] as const;

/** The core-injected per-gateway traffic-capture switch — mirrors backend
 *  `PLUGIN_CAPTURE_CONFIG_KEY` (`backend/src/plugins/manifest.ts`). */
export const PLUGIN_CAPTURE_CONFIG_KEY = 'captureTraffic';

/** Global contract key for every plugin config field using `control: 'mappings'`.
 *  Mirrors backend `PLUGIN_MODEL_MAPPINGS_KEY` (`backend/src/plugins/manifest.ts`). */
export const PLUGIN_MODEL_MAPPINGS_KEY = 'modelMappings';

/** `client.bodyLimits.maxBytes` backend default (32 MiB) — mirrors
 *  `GATEWAY_MAX_BODY_BYTES` (backend/src/config/defaults.ts), the inference-plane
 *  request-body admission cap. Update both copies in the same commit. */
export const DEFAULT_GATEWAY_MAX_BODY_BYTES = 33_554_432;

/** `client.bodyLimits.adminMaxBytes` backend default (8 MiB) — mirrors
 *  `ADMIN_MAX_BODY_BYTES`, the console-plane cap (largest real payload is the
 *  raw-YAML config save). */
export const DEFAULT_ADMIN_MAX_BODY_BYTES = 8_388_608;

/** Bounds the backend clamps the two caps into — mirrors
 *  `BODY_LIMIT_MIN_BYTES` / `BODY_LIMIT_MAX_BYTES`. Out-of-range input is clamped
 *  server-side on load, so the console shows the same floor and ceiling. */
export const BODY_LIMIT_MIN_BYTES = 65_536;
export const BODY_LIMIT_MAX_BYTES = 536_870_912;

/** Operator-uploaded provider-logo cap — mirrors `PROVIDER_LOGO_MAX_BYTES`
 *  (backend/src/config/defaults.ts). The console pre-checks the picked
 *  file so an oversized upload is refused before the POST. */
export const PROVIDER_LOGO_MAX_BYTES = 1_048_576;

/** Member rotation weight ceiling — mirrors backend `MAX_MEMBER_WEIGHT`
 *  (backend/src/providers/selection.ts). The backend clamps every weight on
 *  read; the console clamps its inputs to the same ceiling so a displayed
 *  rotation share never diverges from the effective one. Update both in the
 *  same commit. */
export const MEMBER_WEIGHT_MAX = 1_000_000;

/** `routing.costEscalation` backend default (ADR-0001 §2) — under a cost-mode
 *  pin, a failing lite answer may escalate after the failure (capped at plus)
 *  unless this is `'never'`. Mirrors backend `DEFAULT_CONFIG.routing`. Update
 *  both in the same commit. */
export const DEFAULT_ROUTING_COST_ESCALATION = 'to_fallback_tier';

/** Price labels of the auto tier policy (ADR-0003 §2) — mirrors backend
 *  `PRICE_LABEL_FREE` / `PRICE_LABEL_UNKNOWN` / `DEFAULT_PRICE_LABELS` /
 *  `DEFAULT_TIER_PRICE_LABELS` (backend/src/config/defaults.ts). USD per 1M
 *  tokens, inclusive bounds, last range label is the open top. Update both
 *  copies in the same commit. */
export const PRICE_LABEL_FREE = 'free';
export const PRICE_LABEL_UNKNOWN = 'unknown';
export interface PriceLabel {
  id: string;
  name?: string;
  maxInput?: number;
  maxOutput?: number;
}
export const DEFAULT_PRICE_LABELS: readonly PriceLabel[] = [
  { id: 'economy', maxInput: 0.3, maxOutput: 1.2 },
  { id: 'standard', maxInput: 3, maxOutput: 15 },
  { id: 'flagship' },
];
export const DEFAULT_TIER_PRICE_LABELS: Readonly<Record<'lite' | 'plus' | 'pro' | 'ultra', readonly string[]>> = {
  lite: ['economy', 'free'],
  plus: ['economy', 'standard'],
  pro: ['standard', 'flagship', 'unknown'],
  ultra: ['flagship', 'standard', 'unknown'],
};

/** Shared chip palette for price labels: Models, Tiers auto notes and the
 *  price→tier dialog all resolve their color through this one function. Uses
 *  the theme accent tokens (so light/dark switch together), leaves amber for
 *  warnings and emerald for `free`; range labels follow the saved table order
 *  so adjacent thresholds stay visually distinct, with a hash fallback. */
const PRICE_LABEL_PALETTE = [
  'var(--accent)',
  'var(--accent-blue)',
  'var(--accent-violet)',
  'var(--accent-rose)',
] as const;
const PRICE_LABEL_NAMED_COLORS: Record<string, string> = {
  [PRICE_LABEL_FREE]: 'var(--accent-emerald)',
  [PRICE_LABEL_UNKNOWN]: 'var(--text-dim)',
  economy: PRICE_LABEL_PALETTE[0]!,
  standard: PRICE_LABEL_PALETTE[1]!,
  flagship: PRICE_LABEL_PALETTE[2]!,
};
export const priceLabelColor = (id: string, labels?: readonly PriceLabel[]): string => {
  const named = PRICE_LABEL_NAMED_COLORS[id];
  if (named) return named;
  if (labels) {
    const i = labels.findIndex((l) => l.id === id);
    if (i >= 0) return PRICE_LABEL_PALETTE[i % PRICE_LABEL_PALETTE.length]!;
  }
  let hash = 0;
  for (let i = 0; i < id.length; i++) hash = (hash * 31 + id.charCodeAt(i)) >>> 0;
  return PRICE_LABEL_PALETTE[hash % PRICE_LABEL_PALETTE.length]!;
};

/** Locale key of a fixed price label's display name. */
export const PRICE_LABEL_FIXED_NAME_KEYS: Record<string, string> = {
  [PRICE_LABEL_FREE]: 'tierPolicy.priceLabelFree',
  [PRICE_LABEL_UNKNOWN]: 'tierPolicy.priceLabelUnknown',
};
/** Locale key of a factory range label's display name. */
export const PRICE_LABEL_FACTORY_NAME_KEYS: Record<string, string> = {
  economy: 'tierPolicy.priceLabelEconomy',
  standard: 'tierPolicy.priceLabelStandard',
  flagship: 'tierPolicy.priceLabelFlagship',
};

/** Display name of a price-label id: fixed labels, the operator's name, a
 *  factory id's localized name, else the raw id. Mirrors the backend's
 *  operator-name-wins resolution. Shared by the Tiers page, its price→tier
 *  dialog and the Models page badge. */
export const priceLabelName = (
  t: (key: string, vars?: Record<string, string | number>) => string,
  id: string,
  labels: readonly PriceLabel[],
): string => {
  const fixed = PRICE_LABEL_FIXED_NAME_KEYS[id];
  if (fixed) return t(fixed);
  const custom = labels.find((l) => l.id === id)?.name?.trim();
  if (custom) return custom;
  const factory = PRICE_LABEL_FACTORY_NAME_KEYS[id];
  return factory ? t(factory) : id;
};

/** `routing.effortFallback` backend default (ADR-0011) — the ask is a ceiling
 *  when a model cannot serve it exactly. Mirrors
 *  `DEFAULT_ROUTING_EFFORT_FALLBACK` (backend/src/config/defaults.ts). Update
 *  both in the same commit. */
export const DEFAULT_ROUTING_EFFORT_FALLBACK = 'down';

/** `routing.capabilityPinSwitch` backend default (ADR-0064). */
export const DEFAULT_ROUTING_CAPABILITY_PIN_SWITCH = 'confirm';

/** `routing.capabilityMediaFallback` backend default (ADR-0064). */
export const DEFAULT_ROUTING_CAPABILITY_MEDIA_FALLBACK = 'placeholder';

/** `routing.auto.workProfile` backend default (ADR-0001 §4a) — `auto` resolves
 *  the criteria variant per request from the client family + request shape.
 *  Mirrors backend `DEFAULT_ROUTING_WORK_PROFILE`
 *  (backend/src/config/defaults.ts). Update both in the same commit. */
export const DEFAULT_ROUTING_WORK_PROFILE: WorkProfile = 'auto';

/** `judge.timeoutMs` backend default — mirrors
 *  `DEFAULT_JUDGE_TIMEOUT_MS` (backend/src/config/defaults.ts). */
export const DEFAULT_JUDGE_TIMEOUT_MS = 5000;

/** `systemone.timeoutMs` backend default (the whole decision chain's budget, =
 *  the inbound request bound) — mirrors `DEFAULT_SYSTEMONE_CHAIN_TIMEOUT_MS`
 *  (backend/src/config/defaults.ts). */
export const DEFAULT_SYSTEMONE_CHAIN_TIMEOUT_MS = 300_000;
/** Mirrors backend `SYSTEMONE_CHAIN_TIMEOUT_MIN_MS` / `SYSTEMONE_CHAIN_TIMEOUT_MAX_MS`:
 *  the range the console offers and the surface clamps a typed value into. */
export const SYSTEMONE_CHAIN_TIMEOUT_MIN_MS = 250;
export const SYSTEMONE_CHAIN_TIMEOUT_MAX_MS = 900_000;

/** `retry.failover.windowMs` backend default (failover polling window per
 *  request) — mirrors `DEFAULT_FAILOVER_WINDOW_MS`
 *  (backend/src/config/defaults.ts). Update both in the same commit. */
export const DEFAULT_FAILOVER_WINDOW_MS = 180_000;
export const FAILOVER_WINDOW_MIN_MS = 1_000;
export const FAILOVER_WINDOW_MAX_MS = 900_000;

/** `retry.inplace.maxAttempts` backend default (extra retries on one
 *  candidate) — mirrors `DEFAULT_INPLACE_RETRY_MAX_ATTEMPTS`. */
export const DEFAULT_INPLACE_RETRY_MAX_ATTEMPTS = 2;
export const INPLACE_RETRY_MAX_ATTEMPTS_MAX = 10;

/** `retry.inplace.backoffMs` backend default — mirrors
 *  `DEFAULT_INPLACE_RETRY_BACKOFF_MS` / `INPLACE_RETRY_BACKOFF_MAX_MS`. */
export const DEFAULT_INPLACE_RETRY_BACKOFF_MS = 200;
export const INPLACE_RETRY_BACKOFF_MAX_MS = 10_000;

/** Observation-plane retention (requestCapture / tracePersist / sessionSnapshots)
 *  backend factory default — mirrors `DEFAULT_RETENTION_DAYS`
 *  (backend/src/config/defaults.ts). Update both in the same commit. */
export const DEFAULT_RETENTION_DAYS = 30;

/** `tracePersist.maxTotalMB` backend default — mirrors
 *  `DEFAULT_TRACE_PERSIST_MAX_TOTAL_MB` (backend/src/config/defaults.ts). */
export const DEFAULT_TRACE_PERSIST_MAX_TOTAL_MB = 3072;

/** The protocol a provider def dials when it declares none — mirrors
 *  `DEFAULT_PROTOCOL` / `DEFAULT_PROTOCOLS` (backend/src/providers/protocols-field.ts,
 *  backend/src/opencode/user-config.ts). The custom-provider form shows it
 *  pre-selected so the field is the truth of what gets written. Update both in
 *  the same commit. */
export const DEFAULT_PROVIDER_PROTOCOL = 'openai-chat';
