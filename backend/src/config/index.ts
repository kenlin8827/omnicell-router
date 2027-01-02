import fs from 'node:fs';
import path from 'node:path';
import { parse, stringify } from 'yaml';
import type { BodyLimitsConfig, CircuitBreakerConfig, ComboConfig, ComboModelRef, DirectivesConfig, InterceptPosture, JudgeConfig, MihomoConfig, MihomoCustomRule, MihomoDnsConfig, MihomoGroupType, MihomoManualNode, MihomoRoutingMode, MihomoRuleProvider, MihomoRuleProviderBehavior, MihomoRuleProviderFormat, MihomoRuleTarget, MihomoRuleType, MihomoSubscription, NativeChainConfig, ProxyConfig, ProxyEndpoint, ProxyMode, RateLimitConfig, RequestCaptureConfig, ResponsesChainConfig, RouteEntriesConfig, RouterConfig, SessionSnapshotConfig, StreamingConfig, TierMemberRule, TiersConfig, TracePersistConfig, WebAuthConfig } from './types.js';
import { resolveIngressSocksPort } from '../ingress-proxy/ports.js';
import { ingressUdpProxyEndpointFrom } from '../utils/proxy-endpoint.js';
import { INTERCEPT_POSTURES, lintRules, normalizeRuleTable } from '../ingress-proxy/rules.js';
import { DEFAULT_RETRIABLE_CAUSES, RETRIABLE_CAUSES, type BreakerProviderRulesConfig, type RetriableCauseConfig, type TierCrossPolicy } from '../resilience/types.js';
import { DEFAULT_CIRCUIT_BREAKER_CONFIG, DEFAULT_MAX_RATE_LIMIT_WAIT_MS } from '../resilience/circuit-breaker.js';
import { EFFORT_LADDER, normalizeEffortFallback, WORK_PROFILES, type WorkProfile } from '../types/router.js';
import { resolveDirectivePrefix } from '../pipeline/directives.js';
import { canonicalizeSelectionValues } from '../providers/selection.js';
import { MEMBER_TIER_ORDER, sanitizeEffortMap } from '../providers/member-match.js';
import { completeTiersForWrite, invalidMembershipModeError, withResolvedMembershipMode } from '../providers/tier-membership-mode.js';
import { priceLabelOrderError, sanitizeTiersPriceLabels } from '../providers/price-labels.js';
import { missingNodeCredential, sanitizeTypedNode } from '../egress-proxy/manual-node-spec.js';
import {
  sanitizeMihomoDnsDirectCountry,
  sanitizeMihomoDnsDirectNameservers,
  sanitizeMihomoDnsNameservers,
  sanitizeMihomoDnsSplitMode,
} from '../egress-proxy/mihomo-dns.js';
import {
  MIHOMO_GROUP_NAME_RE,
  isAutoGroupType,
  resolveMihomoGroupGraph,
  sanitizeGroupType,
  sanitizeLoadBalanceStrategy,
} from '../egress-proxy/mihomo-groups.js';
import { ensureEnvScaffold, getEnvPaths, resolveEnvName } from './env.js';
import {
  DEFAULT_INGRESS_PROXY_PORT,
  DEFAULT_INGRESS_PROXY_SOCKS_PORT,
  DEFAULT_INGRESS_FORWARD_TCP,
  DEFAULT_INGRESS_FORWARD_UDP,
  DEFAULT_INGRESS_PROXY_HOST,
  DEFAULT_INGRESS_PROXY_MAX_CONNECTIONS,
  DEFAULT_INGRESS_PROXY_RULES,
  DEFAULT_INGRESS_PROXY_INTERCEPT,
  INGRESS_PROXY_MAX_CONNECTIONS_MIN,
  INGRESS_PROXY_MAX_CONNECTIONS_MAX,
  DEFAULT_PROXY_ACCESS_LOG_PERSIST_DAYS,
  PROXY_ACCESS_LOG_PERSIST_DAYS_MIN,
  PROXY_ACCESS_LOG_PERSIST_DAYS_MAX,
  DEFAULT_HEADROOM_TIMEOUT_MS,
  DEFAULT_DIRECTIVE_PREFIX,
  DEFAULT_HEADROOM_URL,
  DEFAULT_JUDGE_ADOPT_THRESHOLD,
  DEFAULT_JUDGE_EFFORT_FLOOR,
  DEFAULT_JUDGE_TIMEOUT_MS,
  DEFAULT_MAX_BODY_BYTES,
  DEFAULT_INPLACE_RETRY_BUDGET_MS,
  DEFAULT_FAILOVER_WINDOW_MS,
  FAILOVER_WINDOW_MIN_MS,
  FAILOVER_WINDOW_MAX_MS,
  DEFAULT_INPLACE_RETRY_MAX_ATTEMPTS,
  INPLACE_RETRY_MAX_ATTEMPTS_MAX,
  DEFAULT_INPLACE_RETRY_BACKOFF_MS,
  INPLACE_RETRY_BACKOFF_MAX_MS,
  DEFAULT_INPLACE_RETRY_JITTER_MS,
  GATEWAY_MAX_BODY_BYTES,
  ADMIN_MAX_BODY_BYTES,
  BODY_LIMIT_MIN_BYTES,
  BODY_LIMIT_MAX_BYTES,
  DEFAULT_AUTO_RESYNC_FOLLOW_CATALOGS,
  DEFAULT_ROUTE_ENTRIES_MAX,
  DEFAULT_ROUTING_CAPABILITY_MEDIA_FALLBACK,
  DEFAULT_ROUTING_CAPABILITY_PIN_SWITCH,
  DEFAULT_ROUTING_EFFORT_FALLBACK,
  DEFAULT_ROUTING_WORK_PROFILE,
  DEFAULT_GATEWAY_PORT,
  DEFAULT_MIHOMO_CONTROLLER_PORT,
  DEFAULT_MIHOMO_GROUP,
  DEFAULT_MIHOMO_MIXED_PORT,
  DEFAULT_MIHOMO_SUB_INTERVAL_SEC,
  MIHOMO_SUB_INTERVAL_MAX_SEC,
  MIHOMO_SUB_INTERVAL_MIN_SEC,
  MIHOMO_GROUP_INTERVAL_MAX_SEC,
  MIHOMO_GROUP_INTERVAL_MIN_SEC,
  DEFAULT_MIHOMO_GROUP_TOLERANCE_MS,
  MIHOMO_GROUP_TOLERANCE_MAX_MS,
  MIHOMO_RULE_PROVIDERS_MAX,
  DEFAULT_MIHOMO_TEST_URL,
  DEFAULT_MIHOMO_DNS_NAMESERVERS,
  DEFAULT_RETENTION_DAYS,
  DEFAULT_TRACE_PERSIST_MAX_TOTAL_MB,
  DEFAULT_RESPONSES_CHAIN_RETENTION_DAYS,
  DEFAULT_RESPONSES_CHAIN_MAX_TOTAL_MB,
  DEFAULT_RESPONSES_CHAIN_MAX_MEMORY_MB,
  DEFAULT_RESPONSES_CHAIN_MAX_PINNED_CHAINS,
  DEFAULT_NATIVE_CHAIN_TTL_DAYS,
  DEFAULT_NATIVE_CHAIN_MAX_TOTAL_MB,
  DEFAULT_NATIVE_CHAIN_MAX_MEMORY_MB,
  DEFAULT_NATIVE_CHAIN_MEMORY_SESSIONS,
  DEFAULT_NATIVE_CHAIN_MAX_DISK_SESSIONS,
  DEFAULT_NATIVE_CHAIN_MAX_SESSION_MB,
  DEFAULT_NATIVE_CHAIN_MAX_SCOPE_MB,
  DEFAULT_NATIVE_CHAIN_MAX_SCOPE_NODES,
  DEFAULT_RETRY_TOTAL_BUDGET_MS,
  MIHOMO_LAN_DIRECT_RULES,
} from './defaults.js';
import { getRateLimiter } from '../ratelimit/rate-limiter.js';
import { getQuotaProber } from '../quota/prober.js';
import {
  carryForwardFromPreviousSnapshot,
  migrateConfig,
  projectDiskToPreviousVersion,
  toDiskConfig,
  toRuntimeConfig,
  SCHEMA_VERSION,
  type DiskConfig,
  type MigrationResult,
} from './schema.js';
import { getRuntimeConfigRef, registerRuntimeConfigRef } from './runtime.js';
import { DEFAULT_APPEND_REQUEST_HEADERS, DEFAULT_STRIP_REQUEST_HEADERS } from '../utils/client-identity.js';
import { configureGitHubMirrors, parseGitHubMirrors, sanitizeGitHubConfig } from '../utils/github.js';
import { modelRulesFromLists, sanitizeModelEgressRules } from './model-egress-rules.js';
import { sanitizeHostEgressRules } from './host-egress-rules.js';

export { getRuntimeConfigRef, registerRuntimeConfigRef };

/**
 * Routing sanitizer: `routing.auto` is a nested object, so a shallow section
 * merge would drop defaults when an operator edits only `allowedTiers`.
 */
function sanitizeRoutingInput(input: unknown): RouterConfig['routing'] {
  const raw = input !== null && typeof input === 'object' && !Array.isArray(input) ? (input as Record<string, unknown>) : {};
  const rawAuto = raw.auto !== null && typeof raw.auto === 'object' && !Array.isArray(raw.auto)
    ? (raw.auto as Record<string, unknown>)
    : {};
  const allowedTiers = Array.isArray(rawAuto.allowedTiers)
    ? [...new Set(rawAuto.allowedTiers.filter((t): t is 'lite' | 'plus' | 'pro' | 'ultra' =>
        t === 'lite' || t === 'plus' || t === 'pro' || t === 'ultra'))]
    : undefined;
  // Unknown / absent / junk → the shipped default, never a guess: the profile
  // selects which criteria ladder the judge READS (ADR-0001 §4a), so a typo must
  // degrade to `auto` rather than silently pin a ladder the operator never chose.
  const workProfile = (WORK_PROFILES as readonly unknown[]).includes(rawAuto.workProfile)
    ? (rawAuto.workProfile as WorkProfile)
    : DEFAULT_ROUTING_WORK_PROFILE;
  return {
    mode: raw.mode === 'cost' || raw.mode === 'quality' ? raw.mode : 'smart',
    costEscalation: raw.costEscalation === 'never' ? 'never' : 'to_fallback_tier',
    effortFallback: normalizeEffortFallback(raw.effortFallback ?? DEFAULT_ROUTING_EFFORT_FALLBACK),
    capabilityPinSwitch:
      raw.capabilityPinSwitch === 'auto' || raw.capabilityPinSwitch === 'confirm'
        ? raw.capabilityPinSwitch
        : DEFAULT_ROUTING_CAPABILITY_PIN_SWITCH,
    capabilityMediaFallback:
      raw.capabilityMediaFallback === 'placeholder' ||
      raw.capabilityMediaFallback === 'history_only' ||
      raw.capabilityMediaFallback === 'refuse'
        ? raw.capabilityMediaFallback
        : DEFAULT_ROUTING_CAPABILITY_MEDIA_FALLBACK,
    auto: {
      // Preserve an EXPLICIT empty list: it means "no judge adoption", which
      // is different from omitting the key ("all four").
      ...(allowedTiers !== undefined ? { allowedTiers } : {}),
      // Always materialized: the resolved profile is part of the runtime
      // contract the judge reads, so an install that never wrote the key
      // behaves identically to one that wrote `auto`.
      workProfile,
    },
  };
}
// Bootstrap levers (OCR_ENV / OCR_HOME) come from the REAL process environment
// only — there is no .env loader. A file-based override would be a second,
// cwd-dependent source of truth next to the envs/current pointer.

/**
 * Inbound grace defaults: on by default (a sub-second blip should not become
 * a user-visible 429 for a coding agent) but hard-capped — beyond a couple of
 * seconds the wait belongs to the client's own retry loop, not our sockets.
 * Deliberately NOT the outbound `retry.inplace.maxRateLimitWaitMs` budget:
 * that one sleeps out a wait the UPSTREAM named (30 s by default) because the
 * alternative is a cold prompt on another account. Here the window is ours, the
 * client is already holding a socket, and a multi-second stall at the gate is
 * indistinguishable from a hang — so the inbound cap stays sub-second.
 */
export const DEFAULT_INBOUND_GRACE_MS = 1000;
export const MAX_INBOUND_GRACE_MS = 2000;

/**
 * Cap on concurrent inbound grace-wait sleepers. Each sleeper parks a request
 * (and its socket) for up to MAX_INBOUND_GRACE_MS; under a retry storm the
 * denied-path sleepers would otherwise accumulate without bound. Beyond this
 * many, the gate skips the grace wait and fast-fails 429 like any other
 * denial — the window contract is unchanged, only the absorb-burst courtesy
 * is shed under pressure.
 */
export const MAX_GRACE_SLEEPERS = 64;

/**
 * Period between the limiter's durable window checkpoints (rateLimit.persist).
 * The checkpoint is also flushed on graceful shutdown, so this interval is
 * only the crash-loss bound: a hard kill loses at most the last interval of
 * window events (the same honest-loss-bound pattern as the session-manager
 * debounce).
 */
export const RATE_LIMIT_CHECKPOINT_INTERVAL_MS = 30_000;

/**
 * Upper bound on the snapshot drain during a graceful shutdown. The record is
 * assembled in the write worker, so the exit path must AWAIT it to land the
 * last turn; the bound keeps a stalled disk from turning a restart into a hang
 * (the plane fails open by contract, ADR-0038).
 */
export const SNAPSHOT_SHUTDOWN_FLUSH_MS = 2_000;

const DEFAULT_CONFIG: RouterConfig = {
  port: parseInt(process.env.PORT || String(DEFAULT_GATEWAY_PORT), 10),
  host: process.env.HOST || '127.0.0.1',
  adminKey: process.env.OCR_ADMIN_KEY || process.env.ROUTER_API_KEY || undefined,
  // First-boot tier defaults: each rung starts in auto membership over an
  // empty member shell. defaultConfigYaml() writes this into every brand-new
  // config.yaml and the loadConfig() fallback re-applies it when a file has
  // no `tiers:` section. Auto mode projects that rung from the live universe
  // and does not write members; switching a rung to manual never writes
  // members either — a saved member list on disk becomes that rung's manual
  // list verbatim, and a rung without one stays empty until models are ticked
  // in the membership map. Models stay directly callable by full id.
  tiers: {
    lite: { membershipMode: 'auto' },
    plus: { membershipMode: 'auto' },
    pro: { membershipMode: 'auto' },
    ultra: { membershipMode: 'auto' },
  },
  routing: {
    mode: 'smart',
    costEscalation: 'to_fallback_tier',
    capabilityPinSwitch: DEFAULT_ROUTING_CAPABILITY_PIN_SWITCH,
    capabilityMediaFallback: DEFAULT_ROUTING_CAPABILITY_MEDIA_FALLBACK,
    // Materialized, not left to a read-side fallback: the version-mismatch and
    // unreadable-file paths return DEFAULT_CONFIG WITHOUT running
    // sanitizeRoutingInput, so an absent key here would be the one runtime
    // config in the process where the judge sees no profile at all.
    auto: { workProfile: DEFAULT_ROUTING_WORK_PROFILE },
  },
  fallback: {
    enabled: true,
    maxRetries: 1,
    escalateTier: 'plus',
    injectErrorContext: true,
  },
  judge: {
    enabled: false,
    // No model pinned by default — the judge then follows
    // `systemone.defaultModel`.
    timeoutMs: DEFAULT_JUDGE_TIMEOUT_MS,
    collectEnabled: false, // dataset sampling: sampled decisions → data/judge-decisions.jsonl (single-key gate, opt-in)
    effortDecision: false, // judge also decides the thinking level (ADR-0012) — spends thinking tokens, opt-in
    effortFloor: DEFAULT_JUDGE_EFFORT_FLOOR, // lowest level the judge may assign (client-explicit asks are never touched)
    adoptThreshold: DEFAULT_JUDGE_ADOPT_THRESHOLD, // below this the judge answer does not override the default tier
  },
  directives: {
    enabled: true, // false = both the scrub and the effect are off (@ocr-* travel as text)
    prefix: DEFAULT_DIRECTIVE_PREFIX, // reserved namespace; relocatable for OCR-domain prompts
  },
  routeEntries: {
    enabled: true, // experience table: lookup + whitelisted writes + ledger
    snippetEnabled: true, // store first 200 prompt chars for the console (opt-out)
    maxEntries: DEFAULT_ROUTE_ENTRIES_MAX,
  },
  proxy: {
    enabled: false, // opt-in: proxying only when explicitly enabled
    mode: 'url', // ADR-0022: url keeps proxy.url; mihomo routes via the local core
    url: 'http://127.0.0.1:7890',
    modelRules: [],
    hostRules: [],
    mihomo: {
      enabled: false,
      binaryPath: '',
      mixedPort: DEFAULT_MIHOMO_MIXED_PORT,
      controllerPort: DEFAULT_MIHOMO_CONTROLLER_PORT,
      controllerSecret: '',
      subscriptions: [],
      selectedGroup: DEFAULT_MIHOMO_GROUP,
      selectedNodes: {},
      dns: {
        viaProxy: true,
        nameservers: [...DEFAULT_MIHOMO_DNS_NAMESERVERS],
      },
    },
  },
  // Anonymous public GitHub mirrors (ADR-0048). Empty: the origin is the only
  // source until an operator names a regional mirror.
  github: { mirrors: [] },
  ingressProxy: {
    enabled: false, // opt-in: full-capture MITM proxy must be enabled consciously
    port: DEFAULT_INGRESS_PROXY_PORT,
    socksPort: DEFAULT_INGRESS_PROXY_SOCKS_PORT,
    host: DEFAULT_INGRESS_PROXY_HOST,
    forward: { tcp: DEFAULT_INGRESS_FORWARD_TCP, udp: DEFAULT_INGRESS_FORWARD_UDP },
    maxConnections: DEFAULT_INGRESS_PROXY_MAX_CONNECTIONS,
    // Rule table (ADR-0018 Revision 4): the fresh-install seed blind-tunnels
    // everything and follows the outbound proxy when one is configured (`auto`),
    // direct otherwise. Inert until this listener is on, so it costs a fresh
    // install nothing.
    rules: DEFAULT_INGRESS_PROXY_RULES,
    // Interception posture: decrypt only what a capability declares (live
    // client-gateway plugin claims + explicit `ingress: intercept` rows).
    intercept: DEFAULT_INGRESS_PROXY_INTERCEPT,
    accessLog: { enabled: true, persist: true, persistDays: DEFAULT_PROXY_ACCESS_LOG_PERSIST_DAYS },
    // Upstream TLS trust for the origin connections (ADR-0019): system trust store
    // unless the operator names a private CA or disables verification.
    upstreamTls: { insecure: false },
  },
  compression: {
    rtk: { enabled: false },
    headroom: { enabled: false, url: DEFAULT_HEADROOM_URL, timeoutMs: DEFAULT_HEADROOM_TIMEOUT_MS, autoStart: false },
    caveman: { enabled: false, level: 'full' },
  },
  requestCapture: {
    enabled: false, // opt-in: full bodies may contain sensitive data
    retentionDays: DEFAULT_RETENTION_DAYS,
    // 2048 MB rolling pool; a single session seals at 512 MB (maxSessionMB)
    // so one O(n²) agent loop cannot starve the shared budget; the per-body
    // cap (16 MB) is sized for a fully-loaded 2M-token context (~13 MB worst
    // case text+JSON after image scrubbing).
    maxTotalMB: 2048,
    maxBodyBytes: DEFAULT_MAX_BODY_BYTES,
    maxSessionMB: 512,
    storeMedia: true,
    redactSecrets: true, // forced on by CaptureRecorder; a false value is ignored (S-06)
  },
  tracePersist: {
    enabled: true, // default on: console history survives restarts (pure observability data)
    retentionDays: DEFAULT_RETENTION_DAYS,
    maxTotalMB: DEFAULT_TRACE_PERSIST_MAX_TOTAL_MB,
  },
  sessionSnapshots: {
    // ON by default (ADR-0038 amendment): this plane is the PREREQUISITE for the
    // console's message list/tree view and for handoff to another client — not an
    // optional audit extra. Request capture is independently opt-in. The
    // disk/privacy bound is the 30-day retention + 1 GB cap + 8 MB
    // per-request-record cap below, and an operator who wants nothing on disk
    // turns it off.
    enabled: true,
    retentionDays: 30,
    maxTotalMB: 1024,
    maxTurnMB: 8,
  },
  responsesChain: {
    retentionDays: DEFAULT_RESPONSES_CHAIN_RETENTION_DAYS,
    maxTotalMB: DEFAULT_RESPONSES_CHAIN_MAX_TOTAL_MB,
    maxMemoryMB: DEFAULT_RESPONSES_CHAIN_MAX_MEMORY_MB,
    maxPinnedChains: DEFAULT_RESPONSES_CHAIN_MAX_PINNED_CHAINS,
  },
  nativeChain: {
    ttlDays: DEFAULT_NATIVE_CHAIN_TTL_DAYS,
    maxTotalMB: DEFAULT_NATIVE_CHAIN_MAX_TOTAL_MB,
    maxMemoryMB: DEFAULT_NATIVE_CHAIN_MAX_MEMORY_MB,
    memorySessions: DEFAULT_NATIVE_CHAIN_MEMORY_SESSIONS,
    maxDiskSessions: DEFAULT_NATIVE_CHAIN_MAX_DISK_SESSIONS,
    maxSessionMB: DEFAULT_NATIVE_CHAIN_MAX_SESSION_MB,
    maxScopeMB: DEFAULT_NATIVE_CHAIN_MAX_SCOPE_MB,
    maxScopeNodes: DEFAULT_NATIVE_CHAIN_MAX_SCOPE_NODES,
  },
  circuitBreaker: {
    // Global knobs mirror the runtime default exactly once (single source:
    // resilience/circuit-breaker.ts); shadow/persistence/rules below are
    // config-only surfaces with no runtime twin.
    ...DEFAULT_CIRCUIT_BREAKER_CONFIG,
    // Shadow mode (spec docs/design/circuit-breaker-rules-config.md): rules
    // evaluate and record fully but the gate never denies; manual trips,
    // DISABLED and SUSPECT stay enforced.
    shadow: false,
    persistence: {
      debounceMs: 1000,
    },
    // The rule tree. Only today's BEHAVIOR defaults are materialized here
    // (enabled toggles, scopes, enums); per-rule numeric params stay UNSET —
    // the startup resolver falls them back to the global knobs above, so a
    // later global-knob change keeps propagating ("auto" semantics).
    rules: {
      counting: {
        serverErrors: { enabled: true },
        unknownErrors: { enabled: true },
        rateLimitErrors: {},
        clientErrors: { enabled: false },
      },
      trip: {
        quota: { enabled: true, scope: 'auto' },
        auth: { enabled: true, markSuspect: true, scope: 'auto' },
        rateLimit: { enabled: true, scope: 'auto', escalate: { enabled: true } },
        consecutiveFailures: { enabled: true, scope: 'auto' },
        failureRate: { enabled: true, scope: 'auto' },
      },
      recovery: {
        onCanaryFailure: 'backoff',
        halfOpen: {},
      },
    },
  },
  retry: {
    enabled: true,
    totalBudgetMs: DEFAULT_RETRY_TOTAL_BUDGET_MS,
    inplace: {
      enabled: true,
      maxAttempts: DEFAULT_INPLACE_RETRY_MAX_ATTEMPTS,
      backoffMs: DEFAULT_INPLACE_RETRY_BACKOFF_MS,
      jitterMs: DEFAULT_INPLACE_RETRY_JITTER_MS,
      retryOnCauses: [...DEFAULT_RETRIABLE_CAUSES],
      maxRateLimitWaitMs: DEFAULT_MAX_RATE_LIMIT_WAIT_MS,
      budgetMs: DEFAULT_INPLACE_RETRY_BUDGET_MS,
    },
    failover: {
      enabled: true,
      windowMs: DEFAULT_FAILOVER_WINDOW_MS,
      tierCrossPolicy: 'allow_escalate',
    },
  },
  rateLimit: {
    inboundGraceMs: DEFAULT_INBOUND_GRACE_MS,
    persist: { enabled: true },
  },
  // The shipped admission caps live in defaults.ts as the single source; this is
  // the config face of the same two numbers (ADR-0008). A file with no
  // `client.bodyLimits` therefore keeps exactly the pre-knob behavior.
  bodyLimits: {
    maxBytes: GATEWAY_MAX_BODY_BYTES,
    adminMaxBytes: ADMIN_MAX_BODY_BYTES,
  },
  // Follow-catalog auto-resync: default ON (lazy-operator default). Hot-read
  // by the sync module — unlike bodyLimits, no restart required.
  autoResyncFollowCatalogs: DEFAULT_AUTO_RESYNC_FOLLOW_CATALOGS,
  // Two axes (ADR-0008 §1): `allow` streams only when the caller asks;
  // `stream` keeps the provider call on the upstream SSE reader even for JSON
  // callers — TTFT/stall measurement on by default, client timing unchanged.
  streaming: { client: { mode: 'allow' }, upstream: { mode: 'stream' } },
  apiKeys: [],
  models: [],
};

export function getConfigPath(customPath?: string): string {
  // Top priority: an explicit path from the caller (CLI --config, tests).
  if (customPath) return path.resolve(customPath);
  // Otherwise the active environment's own config.yaml. resolveEnvName()
  // fails fast on an unknown env — loud startup error.
  return getEnvPaths().configPath;
}

/**
 * WebAuth sanitizer: shallow-copies and strips anything that must never
 * persist — a hand-written plaintext `password` key (hashes only), so a
 * round-tripped config can't leak or overwrite the stored hash format.
 * (Exported for the environment-archive import path — config/env-archive.ts.)
 */
export function sanitizeWebAuthInput(input: unknown): WebAuthConfig | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined;
  const wa = { ...(input as WebAuthConfig) };
  delete (wa as { password?: unknown }).password;
  return wa;
}

/**
 * Combos sanitizer: each member ref may carry its OWN `effortMap` (per-model
 * translation, ADR-0003), so every member table gets the same trust-boundary
 * clamp as a tier member rule — only EFFORT_LADDER → EFFORT_LADDER pairs
 * survive and an empty result is dropped (`undefined` = passthrough, never
 * `{}`). A combo-level `effortMap` is dropped so the redefined-away
 * block-wide shape never re-persists. Everything else passes through
 * untouched; the registry validates member refs when the combo is applied.
 */
function sanitizeCombos(input: unknown): ComboConfig[] {
  if (!Array.isArray(input)) return [];
  return input.map((entry) => {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return entry as ComboConfig;
    const combo = { ...(entry as ComboConfig) } as ComboConfig & { effortMap?: unknown };
    delete combo.effortMap;
    if (Array.isArray(combo.models)) {
      combo.models = combo.models.map((m) => {
        if (m === null || typeof m !== 'object' || Array.isArray(m)) return m;
        const ref = { ...(m as ComboModelRef) } as ComboModelRef & { effortMap?: unknown };
        const map = sanitizeEffortMap(ref.effortMap);
        if (map) ref.effortMap = map;
        else delete ref.effortMap;
        return ref as ComboModelRef;
      });
    }
    return combo as ComboConfig;
  });
}

/**
 * Judge sanitizer: drops the retired vendor-connection keys (`provider`,
 * `baseUrl`, `apiKey`) left over from the pre-System-One judge, which talked
 * to a hand-configured vendor endpoint. The judge now addresses a REGISTERED
 * model through the gateway's own System One protocol, so those
 * keys are meaningless — and keeping them would re-persist dead settings on
 * every console save. `decisionCapture` joins the drop list after the
 * dataset-sampling move to judge.collectEnabled (old key ignored).
 */
function sanitizeJudgeInput(input: unknown): JudgeConfig {
  const merged = { ...DEFAULT_CONFIG.judge, ...(input as JudgeConfig) } as JudgeConfig & {
    provider?: unknown;
    baseUrl?: unknown;
    apiKey?: unknown;
    decisionCapture?: unknown;
  };
  delete merged.provider;
  delete merged.baseUrl;
  delete merged.apiKey;
  delete merged.decisionCapture;
  // Retired `escalateOnRetry` (automatic retry ladder, replaced by `@ocr-*`
  // directives) must not round-trip into a saved config.yaml.
  delete (merged as { escalateOnRetry?: unknown }).escalateOnRetry;
  // A hand-edited/garbage floor must never silently strip thinking: any value
  // outside the ladder falls back to the default.
  if (!EFFORT_LADDER.includes(merged.effortFloor as (typeof EFFORT_LADDER)[number])) {
    merged.effortFloor = DEFAULT_JUDGE_EFFORT_FLOOR;
  }
  const num = (value: unknown, fallback: number, min: number, max: number): number => {
    const n = Number(value ?? fallback);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
  };
  merged.adoptThreshold = num(merged.adoptThreshold, DEFAULT_JUDGE_ADOPT_THRESHOLD, 0, 1);
  return merged;
}

/**
 * RouteEntries sanitizer: same trust-boundary clamp as resolveRequestCapture's
 * pickPositive — a non-positive `maxEntries` would make the LRU eviction
 * delete every non-human learned row on the next write (silent learned-memory
 * wipe). Finite positive values floor at 1; zero/negative/garbage (including
 * the empty string, which Number() maps to 0) falls back to the default.
 */
function sanitizeRouteEntriesInput(input: unknown): RouteEntriesConfig {
  const base = DEFAULT_CONFIG.routeEntries as RouteEntriesConfig;
  const merged = { ...base, ...(input as RouteEntriesConfig) };
  const cap = Number(merged.maxEntries ?? base.maxEntries);
  merged.maxEntries =
    Number.isFinite(cap) && cap > 0 ? Math.max(1, Math.round(cap)) : (base.maxEntries ?? DEFAULT_ROUTE_ENTRIES_MAX);
  // Retired `escalateOnRetry` (automatic retry ladder, replaced by `@ocr-*`
  // directives) must not round-trip into a saved config.yaml.
  delete (merged as { escalateOnRetry?: unknown }).escalateOnRetry;
  return merged;
}

/**
 * Directives sanitizer: the prefix decides which slice of user text the gateway
 * is allowed to rewrite, so it is validated rather than trusted — an invalid
 * value falls back to the default namespace (`resolveDirectivePrefix`).
 * Unknown keys never round-trip into config.yaml.
 */
function sanitizeDirectivesInput(input: unknown): DirectivesConfig {
  const base = DEFAULT_CONFIG.directives as DirectivesConfig;
  const raw = (input ?? {}) as DirectivesConfig;
  return {
    enabled: raw.enabled !== false,
    prefix: resolveDirectivePrefix(raw.prefix ?? base.prefix),
  };
}

/**
 * Resolve the `requestCapture:` tree from a raw parsed config. Only known
 * fields are picked, so retired/junk keys never round-trip into a saved
 * config.yaml. Raw YAML values pass through unchecked (type enforcement is
 * the consumers' nullish-merge).
 */
function resolveRequestCapture(parsed: any): RequestCaptureConfig {
  const base = DEFAULT_CONFIG.requestCapture as RequestCaptureConfig;
  const raw = (parsed?.requestCapture ?? {}) as Record<string, unknown>;
  // `as` cast: raw YAML is untyped at this boundary; the old spread was too.
  const pick = <K extends 'enabled' | 'dir'>(key: K) => (raw[key] ?? base[key]) as RequestCaptureConfig[K];
  // Trust boundary: a negative maxTotalMB makes the sweep delete EVERY date
  // dir, and a negative maxSessionMB seals every archive at its first event —
  // both irreversible. The console's number inputs run `parseInt(v) || default`,
  // which admits negatives, so clamp here (the one place all callers route
  // through): finite values floor at 1, garbage falls back to the default.
  const pickPositive = <K extends 'retentionDays' | 'maxTotalMB' | 'maxBodyBytes' | 'maxSessionMB'>(key: K): number => {
    const v = Number(raw[key] ?? base[key]);
    return Number.isFinite(v) ? Math.max(1, Math.round(v)) : (base[key] as number);
  };
  // The retired `requestCapture.systemone` subtree (two-gate capture) is
  // deliberately NOT picked — like every unknown key it never round-trips
  // into a saved config.yaml.
  return {
    enabled: pick('enabled'),
    retentionDays: pickPositive('retentionDays'),
    maxTotalMB: pickPositive('maxTotalMB'),
    maxBodyBytes: pickPositive('maxBodyBytes'),
    maxSessionMB: pickPositive('maxSessionMB'),
    // boolean needs the ?? chain (false must survive); deliberately NOT in the
    // pick union, which now types only the boolean/string keys.
    storeMedia: (raw.storeMedia ?? base.storeMedia) as boolean,
    redactSecrets: (raw.redactSecrets ?? base.redactSecrets) as boolean,
    dir: pick('dir'),
  };
}

/**
 * Resolve the `sessionSnapshots:` tree (ADR-0038). Only known keys are picked,
 * so retired/junk keys never round-trip into a saved config.yaml. Numeric caps
 * are floored at 1 for the same irreversibility reason as `requestCapture`
 * (a zero/negative cap would seal every session at its first turn).
 */
function resolveSessionSnapshots(parsed: any): SessionSnapshotConfig {
  const base = DEFAULT_CONFIG.sessionSnapshots as SessionSnapshotConfig;
  const raw = (parsed?.sessionSnapshots ?? {}) as Record<string, unknown>;
  const pickPos = (key: 'retentionDays' | 'maxTotalMB' | 'maxTurnMB'): number => {
    const v = Number(raw[key] ?? base[key]);
    return Number.isFinite(v) ? Math.max(1, Math.round(v)) : (base[key] as number);
  };
  return {
    enabled: (raw.enabled ?? base.enabled) as boolean,
    retentionDays: pickPos('retentionDays'),
    maxTotalMB: pickPos('maxTotalMB'),
    maxTurnMB: pickPos('maxTurnMB'),
    dir: (raw.dir ?? base.dir) as string | undefined,
  };
}

/**
 * Resolve the `tracePersist:` tree. Numeric caps use the same trust-boundary
 * clamp as `requestCapture` / `sessionSnapshots`: finite values floor at 1,
 * garbage falls back to the default — a negative `maxTotalMB` or
 * `retentionDays` reaching `persist.ts` would delete every trace row.
 */
function resolveTracePersistConfig(parsed: any): TracePersistConfig {
  const base = DEFAULT_CONFIG.tracePersist as TracePersistConfig;
  const raw = (parsed?.tracePersist ?? {}) as Record<string, unknown>;
  const pickPos = (key: 'retentionDays' | 'maxTotalMB'): number => {
    const v = Number(raw[key] ?? base[key]);
    return Number.isFinite(v) ? Math.max(1, Math.round(v)) : (base[key] as number);
  };
  return {
    enabled: (raw.enabled ?? base.enabled) as boolean,
    dir: (raw.dir ?? base.dir) as string | undefined,
    retentionDays: pickPos('retentionDays'),
    maxTotalMB: pickPos('maxTotalMB'),
  };
}

/**
 * Resolve the `responsesChain:` tree (ADR-0062 §10). Positive-integer clamp on
 * every cap so a negative/zero hand-edit cannot wipe live `previous_response_id`
 * conversations or collapse the resident chain budget to zero.
 */
function resolveResponsesChainConfig(parsed: any): ResponsesChainConfig {
  const base = DEFAULT_CONFIG.responsesChain as Required<ResponsesChainConfig>;
  const raw = (parsed?.responsesChain && typeof parsed.responsesChain === 'object'
    ? parsed.responsesChain
    : {}) as Record<string, unknown>;
  const pickPos = (key: keyof Required<ResponsesChainConfig>): number => {
    const v = Number(raw[key] ?? base[key]);
    return Number.isFinite(v) ? Math.max(1, Math.round(v)) : base[key];
  };
  return {
    retentionDays: pickPos('retentionDays'),
    maxTotalMB: pickPos('maxTotalMB'),
    maxMemoryMB: pickPos('maxMemoryMB'),
    maxPinnedChains: pickPos('maxPinnedChains'),
  };
}

/**
 * Resolve the `nativeChain:` tree (ADR-0062 §8). Same positive-integer clamp as
 * `responsesChain` / `sessionSnapshots`.
 */
function resolveNativeChainConfig(parsed: any): NativeChainConfig {
  const base = DEFAULT_CONFIG.nativeChain as Required<NativeChainConfig>;
  const raw = (parsed?.nativeChain && typeof parsed.nativeChain === 'object'
    ? parsed.nativeChain
    : {}) as Record<string, unknown>;
  const pickPos = (key: keyof Required<NativeChainConfig>): number => {
    const v = Number(raw[key] ?? base[key]);
    return Number.isFinite(v) ? Math.max(1, Math.round(v)) : base[key];
  };
  return {
    ttlDays: pickPos('ttlDays'),
    maxTotalMB: pickPos('maxTotalMB'),
    maxMemoryMB: pickPos('maxMemoryMB'),
    memorySessions: pickPos('memorySessions'),
    maxDiskSessions: pickPos('maxDiskSessions'),
    maxSessionMB: pickPos('maxSessionMB'),
    maxScopeMB: pickPos('maxScopeMB'),
    maxScopeNodes: pickPos('maxScopeNodes'),
  };
}

/**
 * Resolve the `streaming:` tree (ADR-0008 §1). Only the two registered axes
 * are picked, so a retired key (`enabled` before schemaVersion 3 — rewritten
 * by the v2→v3 migration) or junk never round-trips into a saved config. An
 * unrecognized mode value falls back to the shipping default instead of
 * silently disabling a capability.
 */
function resolveStreamingConfig(raw: unknown): StreamingConfig {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const pickMode = <T extends string>(value: unknown, allowed: readonly T[], fallback: T): T =>
    typeof value === 'string' && (allowed as readonly string[]).includes(value) ? (value as T) : fallback;
  const client = src.client && typeof src.client === 'object' ? (src.client as Record<string, unknown>) : {};
  const upstream = src.upstream && typeof src.upstream === 'object' ? (src.upstream as Record<string, unknown>) : {};
  return {
    client: { mode: pickMode(client.mode, STREAMING_CLIENT_MODES, 'allow') },
    upstream: { mode: pickMode(upstream.mode, STREAMING_UPSTREAM_MODES, 'stream') },
  };
}

/** The two registered mode sets — one declaration, imported by the console contract. */
const STREAMING_CLIENT_MODES = ['allow', 'deny', 'always'] as const;
const STREAMING_UPSTREAM_MODES = ['follow', 'stream', 'buffered'] as const;

/**
 * Resolve the whole `ingressProxy` section (ADR-0018).
 */
function resolveIngressProxyConfig(raw: unknown): RouterConfig['ingressProxy'] {
  const rawFp = (raw ?? {}) as Record<string, any>;
  const fp = { ...DEFAULT_CONFIG.ingressProxy, ...rawFp } as Record<string, any>;
  // The section carries exactly the keys `IngressProxyConfig` declares. Any
  // other key a hand-edited file still holds — a retired key (`bypassHosts`,
  // `viaOutboundProxy`, `mitmHosts`, the interim `egress` / `egressRules` /
  // `decryptRules` shapes, `authToken`, `requireCredential`) or a typo — is
  // dropped here: never folded, never translated, never re-persisted on the
  // next console save. Retired keys are never translated (ADR-0018 §6).
  //
  // `requireCredential` is the retired key an operator must never lose in
  // silence, but the notice does NOT live here: this resolver only ever sees
  // the whitelisted runtime shape, where the key is already gone. The v9→v10
  // migration step (`config/migrations/v9-to-v10.ts`) removes it from the file
  // and emits the warning — see `migrateConfig`'s `warnings`.
  const declared = {
    enabled: fp.enabled,
    port: fp.port,
    // SOCKS5 inlet for raw TCP CONNECT + UDP ASSOCIATE (same loopback/no-auth
    // contract as the HTTP listener; normalized against a port collision).
    socksPort: resolveIngressSocksPort(fp.socksPort, fp.port),
    forward: normalizeForwardConfig(fp.forward),
    // The inbound proxy authenticates nobody, so a non-loopback bind would be
    // an unauthenticated full-capture MITM proxy on the LAN. The value is NOT
    // folded here (see `normalizeIngressProxyHost`): the listener refuses such a
    // bind at start and the console shows that failure, so the resolved config
    // keeps saying what the operator actually asked for.
    host: normalizeIngressProxyHost(fp.host),
    caDir: fp.caDir,
    maxConnections: fp.maxConnections,
    accessLog: fp.accessLog,
    rules: fp.rules,
    /** ADR-0018 Revision 4: only the two declared words survive; anything else
     *  (a typo, a retired spelling) falls back to the claims posture — the
     *  SAFE direction, never to machine-wide decryption. */
    intercept: normalizeInterceptPosture(rawFp.intercept),
    upstreamTls: fp.upstreamTls,
  };
  // An EXPLICIT `rules` array in the user's file wins (even empty — an empty
  // table is a decision); otherwise the shipped default table applies.
  const rules = Array.isArray(rawFp.rules) ? normalizeRuleTable({ rules: rawFp.rules }) : normalizeRuleTable(declared);
  return {
    ...declared,
    rules,
    maxConnections: normalizeMaxConnections(fp.maxConnections),
    accessLog: normalizeAccessLogConfig(fp.accessLog),
    upstreamTls: normalizeUpstreamTlsConfig(fp.upstreamTls),
  } as RouterConfig['ingressProxy'];
}

/**
 * Resolve `ingressProxy.intercept` (ADR-0018 Revision 4): exactly `'claims'`
 * and `'all'` parse; every other value (a typo, a retired word, a non-string)
 * is ignored and the safe posture applies. Junk must never buy machine-wide
 * decryption.
 */
/**
 * `ingressProxy.forward.udp = proxy` needs an outbound endpoint that can carry
 * datagrams. HTTP/HTTPS proxies cannot — refuse the save instead of accepting a
 * configuration whose UDP path could only silently drop or leak direct.
 */
function validateIngressForward(ingressProxyRaw: unknown, proxyRaw: unknown): string | null {
  if (!ingressProxyRaw || typeof ingressProxyRaw !== 'object') return null;
  const fwd = (ingressProxyRaw as { forward?: unknown }).forward;
  if (!fwd || typeof fwd !== 'object') return null;
  if ((fwd as { udp?: unknown }).udp !== 'proxy') return null;
  if (ingressUdpProxyEndpointFrom(proxyRaw as ProxyConfig | undefined)) return null;
  return (
    'ingressProxy.forward.udp=proxy requires a UDP-capable outbound proxy: set proxy.mode=mihomo (mixed port) ' +
    'or proxy.mode=manual with proxy.enabled=true and a socks5:// proxy.url — HTTP/HTTPS proxies cannot carry UDP.'
  );
}

/** Forwarding switches (raw TCP / UDP → outbound proxy); unknown words fall back to defaults. */
function normalizeForwardConfig(raw: unknown): {
  tcp: 'rules' | 'proxy' | 'direct';
  udp: 'reject' | 'proxy' | 'direct';
} {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const tcp =
    obj.tcp === 'proxy' || obj.tcp === 'direct' || obj.tcp === 'rules'
      ? obj.tcp
      : DEFAULT_INGRESS_FORWARD_TCP;
  const udp =
    obj.udp === 'reject' || obj.udp === 'proxy' || obj.udp === 'direct'
      ? obj.udp
      : DEFAULT_INGRESS_FORWARD_UDP;
  return { tcp, udp };
}

function normalizeInterceptPosture(raw: unknown): InterceptPosture {
  return typeof raw === 'string' && (INTERCEPT_POSTURES as readonly string[]).includes(raw)
    ? (raw as InterceptPosture)
    : DEFAULT_INGRESS_PROXY_INTERCEPT;
}

/**
 * The inbound proxy authenticates NOBODY (ADR-0008 §3), so its bind address is
 * a security property, not a preference: only a literal loopback address can
 * serve it. `0.0.0.0` is deliberately NOT folded into loopback here — the
 * listener refuses such a bind at start (`assertIngressProxyBindSafety`), and
 * silently rewriting the operator's address to 127.0.0.1 would hide that.
 */
function normalizeIngressProxyHost(raw: unknown): string {
  const host = typeof raw === 'string' ? raw.trim() : '';
  return host || DEFAULT_INGRESS_PROXY_HOST;
}

/**
 * Resolve `ingressProxy.upstreamTls` (ADR-0019) — same trust boundary as the
 * rest of the section: junk falls back to the system trust store, never to a
 * silently disabled verification. `insecure` is only ever true when the operator
 * literally wrote `true`.
 */
function normalizeUpstreamTlsConfig(raw: unknown): { caFile?: string; insecure: boolean } {
  const r = (raw ?? {}) as Record<string, unknown>;
  const caFile = typeof r.caFile === 'string' && r.caFile.trim() ? r.caFile.trim() : undefined;
  return { ...(caFile ? { caFile } : {}), insecure: r.insecure === true };
}

/**
 * Resolve `ingressProxy.maxConnections` — junk falls back to the default (no
 * coercion), a real number is floored and clamped to the declared bounds so a
 * typo cannot turn the cap into "unlimited" or "reject everything".
 */
function normalizeMaxConnections(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return DEFAULT_INGRESS_PROXY_MAX_CONNECTIONS;
  return Math.min(INGRESS_PROXY_MAX_CONNECTIONS_MAX, Math.max(INGRESS_PROXY_MAX_CONNECTIONS_MIN, Math.floor(raw)));
}

/**
 * Resolve `ingressProxy.accessLog` — same trust boundary as resolveRateLimit:
 * junk values fall back to defaults, not coercion. bodyBytes: absent = the
 * consumer applies DEFAULT_PROXY_ACCESS_LOG_BODY_BYTES (1 MiB, spill-to-file);
 * 0 = headers only; a positive number = per-side inline cap.
 * persistDays clamps to 1..365.
 */
function normalizeAccessLogConfig(raw: unknown): {
  enabled: boolean;
  bodyBytes: number | undefined;
  persist: boolean;
  persistDays: number;
} {
  const r = (raw ?? {}) as Record<string, unknown>;
  const bodyBytes =
    typeof r.bodyBytes === 'number' && Number.isFinite(r.bodyBytes)
      ? Math.max(0, Math.floor(r.bodyBytes))
      : undefined;
  const persistDaysRaw =
    typeof r.persistDays === 'number' && Number.isFinite(r.persistDays)
      ? Math.floor(r.persistDays)
      : DEFAULT_PROXY_ACCESS_LOG_PERSIST_DAYS;
  return {
    enabled: r.enabled !== false,
    bodyBytes,
    persist: r.persist !== false,
    persistDays: Math.min(PROXY_ACCESS_LOG_PERSIST_DAYS_MAX, Math.max(PROXY_ACCESS_LOG_PERSIST_DAYS_MIN, persistDaysRaw)),
  };
}

const BREAKER_TRIP_SCOPE_VALUES: Record<string, true> = {
  auto: true,
  model_credential: true,
  provider_credential: true,
  model: true,
  provider: true,
};

const asBreakerRecord = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

/**
 * Canonicalize every PRESENT breaker trip `scope` value at a WRITE boundary: a
 * stale console tab or raw draft carrying a retired legacy alias (`'pair'` or
 * `'credential'`) would otherwise be written back verbatim. Unknown values
 * resolve to the same `'auto'` fallback the load path applies. An absent scope
 * is left absent (already the default), and sibling fields are preserved.
 *
 * @returns true when at least one value changed.
 */
function canonicalizeCircuitBreakerNode(cbRaw: unknown): boolean {
  const cb = asBreakerRecord(cbRaw);
  const rules = asBreakerRecord(cb?.rules);
  if (!cb || !rules) return false;
  let changed = false;
  /**
   * `sparse` marks a `rules.byProvider` entry: its load path drops an
   * unrecognized scope so the provider inherits the global rule. Writing it as
   * the `'auto'` fallback instead would materialize an override on the next
   * save and silently change the provider's blast radius.
   */
  const canonicalizeTrip = (tripRaw: unknown, sparse: boolean): void => {
    const trip = asBreakerRecord(tripRaw);
    if (!trip) return;
    for (const rule of Object.values(trip)) {
      const rec = asBreakerRecord(rule);
      if (!rec || !('scope' in rec)) continue;
      const canonical =
        rec.scope === 'pair'
          ? 'model_credential'
          : rec.scope === 'credential'
            ? 'provider_credential'
            : typeof rec.scope === 'string' && BREAKER_TRIP_SCOPE_VALUES[rec.scope] === true
              ? rec.scope
              : sparse
                ? undefined
                : 'auto';
      if (canonical === undefined) {
        delete rec.scope;
        changed = true;
      } else if (rec.scope !== canonical) {
        rec.scope = canonical;
        changed = true;
      }
    }
  };
  canonicalizeTrip(rules.trip, false);
  const byProvider = asBreakerRecord(rules.byProvider);
  if (byProvider) {
    for (const provider of Object.values(byProvider)) {
      const provRules = asBreakerRecord(provider);
      if (provRules) canonicalizeTrip(provRules.trip, true);
    }
  }
  return changed;
}

/** Canonicalize breaker scopes in a disk root (grouped `resilience.*` or flat). */
function canonicalizeDiskCircuitBreakerScopes(disk: Record<string, unknown>): boolean {
  let changed = false;
  const resilience = asBreakerRecord(disk.resilience);
  if (resilience && canonicalizeCircuitBreakerNode(resilience.circuitBreaker)) changed = true;
  if (canonicalizeCircuitBreakerNode(disk.circuitBreaker)) changed = true;
  return changed;
}

/**
 * Resolve the `circuitBreaker:` tree from a raw parsed config. Top-level knobs
 * merge shallow (unchanged from the old spread); the NEW `rules` tree merges
 * KEY-BY-KEY at every level (family maps and each rule object), so a partially
 * written rule block can never silently drop its sibling defaults against the
 * shallow merge (spec invariant 5). Numeric per-rule params stay UNSET when
 * absent — the startup resolver (resolveBreakerRules) falls them back to the
 * global knobs; materializing them here would freeze inherited values into the
 * saved YAML. Booleans/enums DO materialize (they encode "today's behavior"
 * without shadowing any knob). Clamps applied at the value level; the
 * cross-field clamps resolve against the effective global fallbacks:
 * maxProbes >= 1, successThreshold <= maxProbes, minCalls <= windowSize.
 * Unknown keys inside the rules tree are dropped (round-trip hygiene, same
 * doctrine as resolveRequestCapture).
 */
function resolveCircuitBreaker(parsed: any): CircuitBreakerConfig {
  const base = DEFAULT_CONFIG.circuitBreaker as CircuitBreakerConfig;
  // `as` cast: raw YAML is untyped at this boundary; same tolerance the old
  // spread-merge had (type enforcement is the consumers' nullish-merge).
  const raw = (parsed?.circuitBreaker ?? {}) as Record<string, any>;
  const merged: CircuitBreakerConfig = { ...base, ...raw };

  // ── value cleaners (trust-boundary validation: junk → unset → fallback) ──
  const ms = (v: unknown): number | undefined =>
    typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined;
  const flag = (v: unknown, fallback: boolean): boolean => (typeof v === 'boolean' ? v : fallback);
  // Read-only input aliases: normalize historical `'pair'` to `'model_credential'`
  // and `'credential'` to `'provider_credential'`.
  const scope = (v: unknown): 'auto' | 'model_credential' | 'provider_credential' | 'model' | 'provider' => {
    if (v === 'pair') return 'model_credential';
    if (v === 'credential') return 'provider_credential';
    return v === 'model_credential' || v === 'provider_credential' || v === 'model' || v === 'provider' ? v : 'auto';
  };
  const canaryMode = (v: unknown): 'backoff' | 'initial' | 'close' =>
    v === 'initial' || v === 'close' ? v : 'backoff';

  // Merge one rule object over an explicit key list (unknown keys dropped —
  // round-trip hygiene): raw value wins per key, null/absent falls to base.
  const obj = (baseObj: object | undefined, rawObj: unknown, keys: readonly string[]): Record<string, unknown> => {
    const src = (rawObj && typeof rawObj === 'object' && !Array.isArray(rawObj) ? rawObj : {}) as Record<string, unknown>;
    const baseRec = (baseObj ?? {}) as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of keys) {
      const raw = src[key];
      out[key] = raw !== undefined && raw !== null ? raw : baseRec[key];
    }
    return out;
  };

  const rawRules = (raw.rules ?? {}) as Record<string, unknown>;
  const c = obj(base.rules?.counting, rawRules.counting, ['serverErrors', 'unknownErrors', 'rateLimitErrors', 'clientErrors']);
  const t = obj(base.rules?.trip, rawRules.trip, ['quota', 'auth', 'rateLimit', 'consecutiveFailures', 'failureRate']);
  const rec = obj(base.rules?.recovery, rawRules.recovery, ['onCanaryFailure', 'cooldownMultiplier', 'halfOpen']);

  const server = obj(base.rules?.counting?.serverErrors, c.serverErrors, ['enabled', 'minCooldownMs']);
  const unknown = obj(base.rules?.counting?.unknownErrors, c.unknownErrors, ['enabled', 'minCooldownMs']);
  const rateCounted = obj(base.rules?.counting?.rateLimitErrors, c.rateLimitErrors, ['minCooldownMs']);
  const client = obj(base.rules?.counting?.clientErrors, c.clientErrors, ['enabled']);
  const quota = obj(base.rules?.trip?.quota, t.quota, ['enabled', 'cooldownMs', 'scope']);
  const auth = obj(base.rules?.trip?.auth, t.auth, ['enabled', 'cooldownMs', 'markSuspect', 'scope']);
  const rate = obj(base.rules?.trip?.rateLimit, t.rateLimit, ['enabled', 'hardTripAboveMs', 'minCooldownMs', 'scope', 'escalate']);
  const rateEscalate = obj(
    base.rules?.trip?.rateLimit?.escalate,
    rate.escalate,
    ['enabled', 'distinctModels', 'windowMs', 'cooldownMs']
  );
  const consec = obj(base.rules?.trip?.consecutiveFailures, t.consecutiveFailures, [
    'enabled', 'threshold', 'initialCooldownMs', 'cooldownMultiplier', 'maxCooldownMs', 'scope',
  ]);
  const rateRule = obj(base.rules?.trip?.failureRate, t.failureRate, [
    'enabled', 'windowSize', 'failureRate', 'minCalls', 'cooldownMs', 'scope',
  ]);
  const halfOpen = obj(base.rules?.recovery?.halfOpen, rec.halfOpen, ['maxProbes', 'successThreshold', 'maxWaitMs']);

  // Effective global fallbacks the cross-field clamps resolve against.
  const globalProbes = Math.max(1, Math.floor(ms(merged.halfOpenMaxProbes) ?? 1));
  const maxProbes = halfOpen.maxProbes !== undefined ? Math.max(1, Math.floor(ms(halfOpen.maxProbes) ?? 1)) : undefined;
  const effProbes = maxProbes ?? globalProbes;
  const successThreshold =
    halfOpen.successThreshold !== undefined
      ? Math.min(Math.max(1, Math.floor(ms(halfOpen.successThreshold) ?? 1)), effProbes)
      : undefined;
  const globalWindow = Math.max(1, Math.floor(ms(merged.slidingWindowSize) ?? 20));
  const windowSize = rateRule.windowSize !== undefined ? Math.max(1, Math.floor(ms(rateRule.windowSize) ?? 1)) : undefined;
  const effWindow = windowSize ?? globalWindow;
  const minCalls =
    rateRule.minCalls !== undefined ? Math.min(Math.max(0, Math.floor(ms(rateRule.minCalls) ?? 0)), effWindow) : undefined;

  const escDistinctModelsRaw = ms(rateEscalate.distinctModels);
  const escDistinctModels =
    escDistinctModelsRaw !== undefined ? Math.max(1, Math.floor(escDistinctModelsRaw)) : undefined;
  const escWindowMsRaw = ms(rateEscalate.windowMs);
  const escWindowMs =
    escWindowMsRaw !== undefined ? Math.max(1, Math.floor(escWindowMsRaw)) : undefined;

  merged.rules = {
    counting: {
      serverErrors: {
        enabled: flag(server.enabled, true),
        minCooldownMs: ms(server.minCooldownMs),
      },
      unknownErrors: {
        enabled: flag(unknown.enabled, true),
        minCooldownMs: ms(unknown.minCooldownMs),
      },
      // Countedness of 429 has NO toggle; only the no-Retry-After floor is settable.
      rateLimitErrors: { minCooldownMs: ms(rateCounted.minCooldownMs) },
      clientErrors: { enabled: flag(client.enabled, false) },
    },
    trip: {
      quota: { enabled: flag(quota.enabled, true), cooldownMs: ms(quota.cooldownMs), scope: scope(quota.scope) },
      auth: {
        enabled: flag(auth.enabled, true),
        cooldownMs: ms(auth.cooldownMs),
        markSuspect: flag(auth.markSuspect, true),
        scope: scope(auth.scope),
      },
      rateLimit: {
        enabled: flag(rate.enabled, true),
        hardTripAboveMs: ms(rate.hardTripAboveMs),
        minCooldownMs: ms(rate.minCooldownMs),
        scope: scope(rate.scope),
        escalate: {
          enabled: flag(rateEscalate.enabled, true),
          distinctModels: escDistinctModels,
          windowMs: escWindowMs,
          cooldownMs: ms(rateEscalate.cooldownMs),
        },
      },
      consecutiveFailures: {
        enabled: flag(consec.enabled, true),
        threshold: consec.threshold !== undefined ? Math.max(1, Math.floor(ms(consec.threshold) ?? 1)) : undefined,
        initialCooldownMs: ms(consec.initialCooldownMs),
        cooldownMultiplier: ms(consec.cooldownMultiplier),
        maxCooldownMs: ms(consec.maxCooldownMs),
        scope: scope(consec.scope),
      },
      failureRate: {
        enabled: flag(rateRule.enabled, true),
        windowSize,
        failureRate:
          typeof rateRule.failureRate === 'number' && rateRule.failureRate >= 0 && rateRule.failureRate <= 1
            ? rateRule.failureRate
            : undefined,
        minCalls,
        cooldownMs: ms(rateRule.cooldownMs),
        scope: scope(rateRule.scope),
      },
    },
    recovery: {
      onCanaryFailure: canaryMode(rec.onCanaryFailure),
      cooldownMultiplier: ms(rec.cooldownMultiplier),
      halfOpen: {
        maxProbes,
        successThreshold,
        maxWaitMs: ms(halfOpen.maxWaitMs),
      },
    },
  };

  // ── sparse per-provider overrides (`rules.byProvider.<providerId>`) ──
  // Only fields actually authored are emitted here — unset fields inherit the
  // global rules/knobs dynamically at each startup resolution. Cross-field
  // clamps resolve against the global effective values when the provider entry
  // does not override them.
  const putBool = (out: Record<string, unknown>, key: string, value: unknown): void => {
    if (typeof value === 'boolean') out[key] = value;
  };
  const putMs = (out: Record<string, unknown>, key: string, value: unknown): void => {
    const n = ms(value);
    if (n !== undefined) out[key] = n;
  };
  const putInt = (out: Record<string, unknown>, key: string, value: unknown, floor: number): void => {
    const n = ms(value);
    if (n !== undefined) out[key] = Math.max(floor, Math.floor(n));
  };
  const validScope = (
    value: unknown
  ): 'auto' | 'model_credential' | 'provider_credential' | 'model' | 'provider' | undefined => {
    if (value === 'pair') return 'model_credential';
    if (value === 'credential') return 'provider_credential';
    return value === 'auto' || value === 'model_credential' || value === 'provider_credential' || value === 'model' || value === 'provider'
      ? value
      : undefined;
  };
  const putScope = (out: Record<string, unknown>, key: string, value: unknown): void => {
    const s = validScope(value);
    if (s !== undefined) out[key] = s;
  };
  const putMode = (out: Record<string, unknown>, key: string, value: unknown): void => {
    if (value === 'backoff' || value === 'initial' || value === 'close') out[key] = value;
  };

  const byProviderRawValue = rawRules.byProvider;
  if (byProviderRawValue !== null && typeof byProviderRawValue === 'object' && !Array.isArray(byProviderRawValue)) {
    const byProvider: Record<string, BreakerProviderRulesConfig> = {};
    const fallbackProbes = maxProbes ?? globalProbes;
    const fallbackWindow = windowSize ?? globalWindow;
    for (const [providerId, rawProvider] of Object.entries(byProviderRawValue as Record<string, unknown>)) {
      if (!providerId.trim()) continue;
      const entry = (rawProvider ?? {}) as Record<string, unknown>;
      const out: BreakerProviderRulesConfig = {};

      const countingRaw = (entry.counting ?? {}) as Record<string, unknown>;
      const countingOut: Record<string, unknown> = {};
      for (const name of ['serverErrors', 'unknownErrors', 'rateLimitErrors', 'clientErrors'] as const) {
        const src = (countingRaw[name] ?? {}) as Record<string, unknown>;
        const dst: Record<string, unknown> = {};
        if (name === 'clientErrors') {
          putBool(dst, 'enabled', src.enabled);
        } else if (name === 'rateLimitErrors') {
          putMs(dst, 'minCooldownMs', src.minCooldownMs);
        } else {
          putBool(dst, 'enabled', src.enabled);
          putMs(dst, 'minCooldownMs', src.minCooldownMs);
        }
        if (Object.keys(dst).length) countingOut[name] = dst;
      }
      if (Object.keys(countingOut).length) out.counting = countingOut as BreakerProviderRulesConfig['counting'];

      const tripRaw = (entry.trip ?? {}) as Record<string, unknown>;
      const tripOut: Record<string, unknown> = {};
      const quotaRaw = (tripRaw.quota ?? {}) as Record<string, unknown>;
      const quotaOut: Record<string, unknown> = {};
      putBool(quotaOut, 'enabled', quotaRaw.enabled);
      putMs(quotaOut, 'cooldownMs', quotaRaw.cooldownMs);
      putScope(quotaOut, 'scope', quotaRaw.scope);
      if (Object.keys(quotaOut).length) tripOut.quota = quotaOut;

      const authRaw = (tripRaw.auth ?? {}) as Record<string, unknown>;
      const authOut: Record<string, unknown> = {};
      putBool(authOut, 'enabled', authRaw.enabled);
      putMs(authOut, 'cooldownMs', authRaw.cooldownMs);
      putBool(authOut, 'markSuspect', authRaw.markSuspect);
      putScope(authOut, 'scope', authRaw.scope);
      if (Object.keys(authOut).length) tripOut.auth = authOut;

      const rateRaw = (tripRaw.rateLimit ?? {}) as Record<string, unknown>;
      const rateOut: Record<string, unknown> = {};
      putBool(rateOut, 'enabled', rateRaw.enabled);
      putMs(rateOut, 'hardTripAboveMs', rateRaw.hardTripAboveMs);
      putMs(rateOut, 'minCooldownMs', rateRaw.minCooldownMs);
      putScope(rateOut, 'scope', rateRaw.scope);
      const escRaw = (rateRaw.escalate ?? {}) as Record<string, unknown>;
      const escOut: Record<string, unknown> = {};
      putBool(escOut, 'enabled', escRaw.enabled);
      putInt(escOut, 'distinctModels', escRaw.distinctModels, 1);
      putInt(escOut, 'windowMs', escRaw.windowMs, 1);
      putMs(escOut, 'cooldownMs', escRaw.cooldownMs);
      if (Object.keys(escOut).length) rateOut.escalate = escOut;
      if (Object.keys(rateOut).length) tripOut.rateLimit = rateOut;

      const consecRaw = (tripRaw.consecutiveFailures ?? {}) as Record<string, unknown>;
      const consecOut: Record<string, unknown> = {};
      putBool(consecOut, 'enabled', consecRaw.enabled);
      putInt(consecOut, 'threshold', consecRaw.threshold, 1);
      putMs(consecOut, 'initialCooldownMs', consecRaw.initialCooldownMs);
      putMs(consecOut, 'cooldownMultiplier', consecRaw.cooldownMultiplier);
      putMs(consecOut, 'maxCooldownMs', consecRaw.maxCooldownMs);
      putScope(consecOut, 'scope', consecRaw.scope);
      if (Object.keys(consecOut).length) tripOut.consecutiveFailures = consecOut;

      const failureRaw = (tripRaw.failureRate ?? {}) as Record<string, unknown>;
      const failureOut: Record<string, unknown> = {};
      putBool(failureOut, 'enabled', failureRaw.enabled);
      let effectiveWindow = fallbackWindow;
      const rawWindow = ms(failureRaw.windowSize);
      if (rawWindow !== undefined) {
        effectiveWindow = Math.max(1, Math.floor(rawWindow));
        failureOut.windowSize = effectiveWindow;
      }
      if (typeof failureRaw.failureRate === 'number' && Number.isFinite(failureRaw.failureRate) && failureRaw.failureRate >= 0 && failureRaw.failureRate <= 1) {
        failureOut.failureRate = failureRaw.failureRate;
      }
      const rawMinCalls = ms(failureRaw.minCalls);
      if (rawMinCalls !== undefined) {
        failureOut.minCalls = Math.min(Math.max(0, Math.floor(rawMinCalls)), effectiveWindow);
      }
      putMs(failureOut, 'cooldownMs', failureRaw.cooldownMs);
      putScope(failureOut, 'scope', failureRaw.scope);
      if (Object.keys(failureOut).length) tripOut.failureRate = failureOut;
      if (Object.keys(tripOut).length) out.trip = tripOut as BreakerProviderRulesConfig['trip'];

      const recRaw = (entry.recovery ?? {}) as Record<string, unknown>;
      const recOut: Record<string, unknown> = {};
      putMode(recOut, 'onCanaryFailure', recRaw.onCanaryFailure);
      putMs(recOut, 'cooldownMultiplier', recRaw.cooldownMultiplier);
      const hoRaw = (recRaw.halfOpen ?? {}) as Record<string, unknown>;
      const hoOut: Record<string, unknown> = {};
      let effectiveProbes = fallbackProbes;
      const rawMaxProbes = ms(hoRaw.maxProbes);
      if (rawMaxProbes !== undefined) {
        effectiveProbes = Math.max(1, Math.floor(rawMaxProbes));
        hoOut.maxProbes = effectiveProbes;
      }
      const rawThreshold = ms(hoRaw.successThreshold);
      if (rawThreshold !== undefined) {
        hoOut.successThreshold = Math.min(Math.max(1, Math.floor(rawThreshold)), effectiveProbes);
      }
      putMs(hoOut, 'maxWaitMs', hoRaw.maxWaitMs);
      if (Object.keys(hoOut).length) recOut.halfOpen = hoOut;
      if (Object.keys(recOut).length) out.recovery = recOut as BreakerProviderRulesConfig['recovery'];

      if (Object.keys(out).length) byProvider[providerId] = out;
    }
    if (Object.keys(byProvider).length) merged.rules.byProvider = byProvider;
  }

  merged.shadow = flag(raw.shadow, false);
  const rawPersistence = (raw.persistence ?? {}) as Record<string, unknown>;
  merged.persistence = { debounceMs: ms(rawPersistence.debounceMs) ?? 1000 };

  return merged;
}

/**
 * Resolve the `rateLimit:` tree (policy knobs only — the windows themselves
 * are `apiKeys[].limits` / the `credentials:` overlay). Junk falls back to the
 * default, values are floored at 0 (disable) and hard-capped at
 * MAX_INBOUND_GRACE_MS; unknown keys are dropped (round-trip hygiene, same
 * doctrine as resolveRequestCapture). `persist.enabled` defaults to true —
 * only an explicit `false` disables the ledger store. Exported for tests.
 */
/**
 * Resolve the `client.bodyLimits` tree (ADR-0008) — the two request-body
 * admission caps. `clampRange` is the same trust-boundary cleaner the grace
 * window uses: a cap is a MEMORY promise the gateway makes for every in-flight
 * request, so junk (string, NaN, negative) falls back to the shipped default and
 * an absurd number is clamped to `BODY_LIMIT_MIN_BYTES`..`BODY_LIMIT_MAX_BYTES`
 * instead of being honoured. Both bounds and the two defaults come from
 * defaults.ts -- never re-declared here.
 *
 * Both members are always present on the resolved object: a partial file must not
 * turn the other plane's cap undefined, and the boot-time installer
 * (`surfaces/body-admission.ts`) treats undefined as "use the default" anyway.
 */
export function resolveBodyLimits(parsed: any): BodyLimitsConfig {
  const raw = (parsed?.bodyLimits ?? {}) as Record<string, unknown>;
  const base = DEFAULT_CONFIG.bodyLimits as BodyLimitsConfig;
  return {
    maxBytes: clampRange(raw.maxBytes, BODY_LIMIT_MIN_BYTES, BODY_LIMIT_MAX_BYTES, base.maxBytes as number),
    adminMaxBytes: clampRange(
      raw.adminMaxBytes,
      BODY_LIMIT_MIN_BYTES,
      BODY_LIMIT_MAX_BYTES,
      base.adminMaxBytes as number
    ),
  };
}

export function resolveRateLimit(parsed: any): RateLimitConfig {
  const raw = (parsed?.rateLimit ?? {}) as Record<string, unknown>;
  const v = raw.inboundGraceMs;
  // Same trust-boundary cleaner as resolveCircuitBreaker's `ms()`: non-number
  // (e.g. a quoted string in YAML) is junk → default, not coercion.
  const graceMs =
    typeof v === 'number' && Number.isFinite(v) && v >= 0
      ? Math.min(Math.floor(v), MAX_INBOUND_GRACE_MS)
      : DEFAULT_INBOUND_GRACE_MS;
  const persistRaw = (raw.persist ?? {}) as Record<string, unknown>;
  return { inboundGraceMs: graceMs, persist: { enabled: persistRaw.enabled !== false } };
}

/** One-shot guard for the schema-version mismatch warning (loadConfig runs per request on some paths). */
let _schemaVersionWarned = false;
/** One-shot guard for the schemaVersion-position warning. */
let _schemaOrderWarned = false;
/** One-shot guard for the ingress-proxy rule-table lint (ADR-0018). */
let _rulesLintWarned = false;
/**
 * The port the config FILE names, captured on the read path. The `PORT` env
 * lever overrides the LISTEN port but must never become a file value: a
 * `PORT=4700 bun run dev` boot would otherwise persist 4700 onto an installed
 * gateway's config.yaml (boot-time saves such as the catalog sync run
 * unconditionally) and silently relocate that gateway on its next restart.
 */
let _diskPort: number | undefined;

/**
 * Boot-time egress lint (ADR-0018). The console renders the same codes per row
 * with translations, but a hand-edited config.yaml never opens the console —
 * one warn per process so a table that cannot do what it says is never silent.
 *
 * Gated on `ingressProxy.enabled`: with the listener off the table routes
 * nothing, so warning about it would be noise on every fresh install.
 */
function warnIngressProxyRulesOnce(raw: unknown, proxyEnabled: boolean): void {
  if (_rulesLintWarned) return;
  const fp = (raw ?? {}) as Record<string, any>;
  if (fp.enabled !== true) return;
  _rulesLintWarned = true;
  // Lint the RAW rows (position-preserving): `lintRules` runs the same parse as
  // the resolver, so a warning's index addresses the row the operator typed.
  for (const w of lintRules(fp.rules, proxyEnabled, normalizeInterceptPosture(fp.intercept))) {
    const at = w.ruleIndex === undefined ? '' : ` rule #${w.ruleIndex + 1}`;
    console.warn(`[Config] ingressProxy.rules${at}: ${w.code}${w.detail ? ` (${w.detail})` : ''}`);
  }
}

const SUBSCRIPTION_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

function clampPort(value: unknown, fallback: number): number {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN;
  if (!Number.isInteger(n) || n < 1 || n > 65535) return fallback;
  return n;
}

/** Numeric field clamped to a range, with the shipped default for junk. */
function clampRange(value: unknown, min: number, max: number, fallback: number): number {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN;
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

const RETRIABLE_CAUSE_SET = new Set<string>(RETRIABLE_CAUSES);
const TIER_CROSS_POLICIES: readonly TierCrossPolicy[] = ['same_tier_only', 'allow_escalate'];

/**
 * `retry` section sanitizer (load and save write boundary). Business clamping
 * lives here, never in a migration step (ADR-0016):
 * - `inplace.maxAttempts` / `backoffMs` clamped into their shipped bounds
 *   (default 2 retries × exponential backoff);
 * - `failover.windowMs` clamped into its window bounds (default 180 s);
 * - the retired `failover.maxAttempts` key is dropped (the explicit field list
 *   means it can never ride a spread back onto disk — schema v26 removed it).
 */
function resolveRetryConfig(input: unknown): NonNullable<RouterConfig['retry']> {
  const asRecord = (value: unknown): Record<string, unknown> =>
    value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  const flat = asRecord(input);
  const raw = asRecord(flat.retry);
  const rawInplace = asRecord(raw.inplace);
  const rawFailover = asRecord(raw.failover);
  const nonNegative = (value: unknown): number | undefined =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
  const defaults = DEFAULT_CONFIG.retry;
  const defaultInplace = defaults?.inplace;
  const defaultFailover = defaults?.failover;
  const inplace: NonNullable<NonNullable<RouterConfig['retry']>['inplace']> = {
    enabled: typeof rawInplace.enabled === 'boolean' ? rawInplace.enabled : defaultInplace?.enabled,
    maxAttempts: clampRange(
      rawInplace.maxAttempts,
      0,
      INPLACE_RETRY_MAX_ATTEMPTS_MAX,
      DEFAULT_INPLACE_RETRY_MAX_ATTEMPTS,
    ),
    backoffMs: clampRange(
      rawInplace.backoffMs,
      0,
      INPLACE_RETRY_BACKOFF_MAX_MS,
      DEFAULT_INPLACE_RETRY_BACKOFF_MS,
    ),
    jitterMs: nonNegative(rawInplace.jitterMs) ?? defaultInplace?.jitterMs,
    retryOnCauses: Array.isArray(rawInplace.retryOnCauses)
      ? rawInplace.retryOnCauses.filter(
          (cause): cause is RetriableCauseConfig => typeof cause === 'string' && RETRIABLE_CAUSE_SET.has(cause),
        )
      : [...DEFAULT_RETRIABLE_CAUSES],
    maxRateLimitWaitMs: nonNegative(rawInplace.maxRateLimitWaitMs) ?? defaultInplace?.maxRateLimitWaitMs,
    budgetMs: nonNegative(rawInplace.budgetMs) ?? defaultInplace?.budgetMs,
  };
  const tierCrossPolicy = TIER_CROSS_POLICIES.find((p) => p === rawFailover.tierCrossPolicy);
  const failover: NonNullable<NonNullable<RouterConfig['retry']>['failover']> = {
    enabled: typeof rawFailover.enabled === 'boolean' ? rawFailover.enabled : defaultFailover?.enabled,
    windowMs: clampRange(rawFailover.windowMs, FAILOVER_WINDOW_MIN_MS, FAILOVER_WINDOW_MAX_MS, DEFAULT_FAILOVER_WINDOW_MS),
    tierCrossPolicy: tierCrossPolicy ?? defaultFailover?.tierCrossPolicy,
  };
  return {
    enabled: typeof raw.enabled === 'boolean' ? raw.enabled : defaults?.enabled,
    totalBudgetMs: nonNegative(raw.totalBudgetMs) ?? defaults?.totalBudgetMs,
    inplace,
    failover,
  };
}

/**
 * `proxy.mihomo.groupInterval`: absent (or junk) stays undefined so
 * `renderMihomoConfig` can apply the shipped default; an explicit number is
 * clamped into the cadence bounds. Pinning a default here would freeze
 * today's value into every saved file and silently override later changes.
 */
function sanitizeGroupInterval(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined;
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN;
  if (!Number.isFinite(n)) return undefined;
  return Math.min(MIHOMO_GROUP_INTERVAL_MAX_SEC, Math.max(MIHOMO_GROUP_INTERVAL_MIN_SEC, Math.round(n)));
}

/**
 * Endpoint ids use stable ASCII slugs. Names share the group-name rule and
 * previously saved names are retained; new names are validated at the route.
 */
const PROXY_ENDPOINT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** Bounded so an accidental paste of a subscription dump cannot slow match time. */
const PROXY_ENDPOINTS_MAX = 64;

/**
 * URL-mode named endpoints (ADR-0022 amendment 2026-12-28). Same whitelist
 * discipline as every other operator table: junk is dropped, ids are unique,
 * and exactly one row is primary. URL scheme rules match the legacy
 * `proxy.url` (http/https/socks5/socks5h); a row with an unusable URL is
 * dropped rather than loaded into the dialer, because one bad endpoint would
 * break every dial that resolves to it. Returns `undefined` for an absent or
 * fully-evaporated list so the legacy `proxy.url` stays the single endpoint
 * (additive: a pre-amendment file round-trips unchanged).
 */
function sanitizeEndpoints(value: unknown): ProxyEndpoint[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const seenIds = new Set<string>();
  const seenNames = new Set<string>();
  const out: ProxyEndpoint[] = [];
  let firstPrimaryIdx = -1;
  for (const raw of value) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const r = raw as ProxyEndpoint;
    const id = typeof r.id === 'string' ? r.id.trim() : '';
    const name = typeof r.name === 'string' ? r.name.trim() : '';
    const url = typeof r.url === 'string' ? r.url.trim() : '';
    // Name dedupe is case-insensitive because route matching is: two rows whose
    // names differ only in case would make a route target ambiguous.
    const nameKey = name.toLowerCase();
    if (!PROXY_ENDPOINT_ID_RE.test(id) || !name || seenIds.has(id) || seenNames.has(nameKey)) continue;
    if (!validProxyUrlScheme(url)) continue;
    if (out.length >= PROXY_ENDPOINTS_MAX) break;
    seenIds.add(id);
    seenNames.add(nameKey);
    if (firstPrimaryIdx === -1 && r.primary === true) firstPrimaryIdx = out.length;
    out.push({ id, name, url, ...(r.primary === true ? { primary: true } : {}) });
  }
  if (!out.length) return undefined;
  // Exactly one primary: if none was marked, the first row is primary (an
  // endpoint list with no primary is meaningless — includes would resolve to
  // no-endpoint). If several were marked, keep only the first.
  out.forEach((row, i) => {
    if (i === firstPrimaryIdx || (firstPrimaryIdx === -1 && i === 0)) row.primary = true;
    else delete row.primary;
  });
  return out;
}

/** True for the four schemes the manual dialer speaks (mirrors `globalProxyEndpoint`). */
function validProxyUrlScheme(url: string): boolean {
  if (!url) return false;
  try {
    const p = new URL(url).protocol;
    return p === 'http:' || p === 'https:' || p === 'socks5:' || p === 'socks5h:';
  } catch {
    return false;
  }
}

/** Upper bound: a rule table longer than this is a subscription dump, not an
 *  operator's decision, and it would slow every request at match time. */
const CUSTOM_RULES_MAX = 256;
const CUSTOM_RULE_PAYLOAD_MAX = 512;
/** Longest provenance label kept on a rule (a name, not a document). */
const CUSTOM_RULE_SOURCE_MAX = 40;

/** The one rule-type whitelist: the sanitizer validates against it, the
 *  subscription importer maps against it, and the console offers exactly it.
 *
 *  `GEOIP` / `GEOSITE` read the downloaded geo databases, and `RULE-SET`
 *  references an offline-managed `ruleProviders` entry rendered as `type: file`.
 *  Save routes and the sidecar refuse missing geo or rule-set files before
 *  mihomo parses the config (ADR-0022). */
export const MIHOMO_CUSTOM_RULE_TYPES = [
  'DOMAIN', 'DOMAIN-SUFFIX', 'DOMAIN-KEYWORD',
  'IP-CIDR', 'IP-CIDR6',
  'GEOIP', 'GEOSITE',
  'RULE-SET',
  'DST-PORT', 'SRC-PORT',
  'PROCESS-NAME', 'PROCESS-PATH',
] as const;

export const MIHOMO_CUSTOM_RULES_MAX = CUSTOM_RULES_MAX;

const CUSTOM_RULE_TYPES = new Set<string>(MIHOMO_CUSTOM_RULE_TYPES);

/** Built-in mihomo proxy names a rule may always target. `PROXY` resolves to
 *  the main group (`selectedGroup`) at render time. */
const BUILTIN_RULE_TARGETS = new Set<string>(['PROXY', 'DIRECT', 'REJECT']);

/**
 * Whitelist custom rules on every read.
 *
 * Everything is validated against fixed sets because these strings are written
 * VERBATIM into the generated YAML as `TYPE,payload,target`: a payload carrying
 * a newline or a comma would splice extra fields (or whole rules) into the
 * document. Unknown types are DROPPED rather than passed through — mihomo's
 * behaviour with a rule it cannot evaluate is either a hard load failure or a
 * silent fallthrough, and an operator cannot debug either from the console.
 *
 * `GEOIP`/`GEOSITE` survive the whitelist but their DATA does not: the save
 * route and the sidecar both refuse a geo-rule config while the geo files are
 * missing (ADR-0022), so a valid row can never reach a core that would exit on
 * it.
 */
function canonicalRuleTarget(
  raw: unknown,
  customGroupNames: readonly string[],
  manualNodeNames: readonly string[] = [],
): MihomoRuleTarget {
  if (typeof raw !== 'string') return 'PROXY';
  const value = raw.trim();
  if (!value) return 'PROXY';
  const upper = value.toUpperCase();
  if (BUILTIN_RULE_TARGETS.has(upper)) return upper;
  const lower = value.toLowerCase();
  // Custom group and manual node names keep their configured casing; match
  // case-insensitively and write the canonical spelling back so a hand-edited
  // file cannot drift.
  const groupMatch = customGroupNames.find((name) => name.toLowerCase() === lower);
  if (groupMatch) return groupMatch;
  const nodeMatch = manualNodeNames.find((name) => name.toLowerCase() === lower);
  return nodeMatch ?? 'PROXY';
}

function sanitizeCustomRules(
  raw: unknown,
  customGroupNames: readonly string[],
  manualNodeNames: readonly string[] = [],
  ruleProviderIds: readonly string[] = [],
): MihomoCustomRule[] {
  if (!Array.isArray(raw)) return [];
  const providerByKey = new Map(ruleProviderIds.map((id) => [id.toLowerCase(), id]));
  const out: MihomoCustomRule[] = [];
  for (const item of raw) {
    if (out.length >= CUSTOM_RULES_MAX) break;
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const type = typeof rec.type === 'string' ? rec.type.trim().toUpperCase() : '';
    const rawPayload = typeof rec.payload === 'string' ? rec.payload.trim() : '';
    const payload = type === 'RULE-SET'
      ? (providerByKey.get(rawPayload.toLowerCase()) ?? rawPayload)
      : rawPayload;
    if (!CUSTOM_RULE_TYPES.has(type)) continue;
    if (!payload || payload.length > CUSTOM_RULE_PAYLOAD_MAX) continue;
    // One line, no separators: the payload becomes a single YAML list entry.
    if (payload.includes(',') || payload.includes('\n') || payload.includes('\r')) continue;
    // Provenance is metadata, not routing: keep it short and printable, but a
    // junk label must not cost the rule.
    // eslint-disable-next-line no-control-regex
    const sourceRaw = typeof rec.source === 'string' ? rec.source.replace(/[\u0000-\u001f\u007f]/g, ' ').trim() : '';
    out.push({
      type: type as MihomoRuleType,
      payload,
      target: canonicalRuleTarget(rec.target, customGroupNames, manualNodeNames),
      ...(sourceRaw ? { source: sourceRaw.slice(0, CUSTOM_RULE_SOURCE_MAX) } : null),
    });
  }
  return out;
}

function sanitizeSubscriptions(raw: unknown): MihomoSubscription[] {
  if (!Array.isArray(raw)) return [];
  const out: MihomoSubscription[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === 'string' ? rec.id.trim() : '';
    const name = typeof rec.name === 'string' ? rec.name.trim() : '';
    const url = typeof rec.url === 'string' ? rec.url.trim() : '';
    if (!SUBSCRIPTION_ID_RE.test(id) || !name || seen.has(id)) continue;
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue;
    } catch {
      continue;
    }
    seen.add(id);
    let interval = DEFAULT_MIHOMO_SUB_INTERVAL_SEC;
    if (typeof rec.interval === 'number' && Number.isFinite(rec.interval)) {
      interval = Math.min(MIHOMO_SUB_INTERVAL_MAX_SEC, Math.max(MIHOMO_SUB_INTERVAL_MIN_SEC, Math.round(rec.interval)));
    }
    // A free-form mihomo name (`DIRECT`, a node, or the generated group). Not
    // checked against the live proxy table: existence is a runtime fact and a
    // stale name must not block the file from loading.
    const proxy = typeof rec.proxy === 'string' ? rec.proxy.trim().slice(0, 80) : '';
    out.push({
      id,
      name: name.slice(0, 80),
      url,
      interval,
      ...(proxy ? { proxy } : {}),
      enabled: rec.enabled !== false,
    });
  }
  return out;
}

const MANUAL_NODE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
/** Longest raw proxy mapping kept per node (a mapping, not a document). */
const MANUAL_NODE_YAML_MAX = 16 * 1024;
/** Names mihomo already owns; a manual proxy may not shadow one. */
const MANUAL_NODE_RESERVED_NAMES: Record<string, true> = {
  DIRECT: true, REJECT: true, PASS: true, GLOBAL: true, COMPATIBLE: true,
};
function cleanNodeText(raw: unknown, max: number): string {
  if (typeof raw !== 'string') return '';
  const value = raw.trim();
  if (!value || value.length > max) return '';
  // One line, printable: these strings land in the generated YAML and in
  // mihomo's own parser; a control character can only break it.
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(value)) return '';
  return value;
}

function cleanNodeHost(raw: unknown, max: number): string {
  const value = cleanNodeText(raw, max);
  return value && !/\s/.test(value) ? value : '';
}

/**
 * Whitelist hand-authored nodes on every read (ADR-0022).
 *
 * Only the fields belonging to the declared protocol survive: switching a
 * node's type must not leave a stale uuid or password in the generated YAML.
 * A row missing its identity or credentials is DROPPED — the core would fail
 * to load the whole config for one bad proxy, and a silent fall-through is
 * worse than an empty list the console can show.
 */
function sanitizeManualNodes(raw: unknown, groups: readonly string[]): MihomoManualNode[] {
  // A proxy named like a generated group (or a built-in) makes mihomo reject
  // the whole config; the route checks this too, but a hand-edited file must
  // not get past the loader.
  const upperGroups = new Set(groups.map((group) => group.toUpperCase()));
  const reserved = (name: string): boolean => {
    const upper = name.toUpperCase();
    return upper in MANUAL_NODE_RESERVED_NAMES || upperGroups.has(upper);
  };
  if (!Array.isArray(raw)) return [];
  const out: MihomoManualNode[] = [];
  const seenIds = new Set<string>();
  const seenNames = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === 'string' ? rec.id.trim() : '';
    if (!MANUAL_NODE_ID_RE.test(id) || seenIds.has(id)) continue;
    const rawYaml = typeof rec.yaml === 'string' ? rec.yaml.trim() : '';
    if (rawYaml) {
      // Raw pasted mapping: the operator owns every key, so only the identity
      // fields are validated. `stringify` is the canonical form (anchors and
      // aliases resolved), which is also what the console edits.
      if (rawYaml.length > MANUAL_NODE_YAML_MAX) continue;
      let mapping: unknown;
      try {
        mapping = parse(rawYaml);
      } catch {
        continue;
      }
      if (!mapping || typeof mapping !== 'object' || Array.isArray(mapping)) continue;
      const proxy = mapping as Record<string, unknown>;
      const name = cleanNodeText(proxy.name, 64);
      const type = typeof proxy.type === 'string' ? proxy.type.trim().toLowerCase().slice(0, 32) : '';
      const server = cleanNodeHost(proxy.server, 253);
      const rawPort = typeof proxy.port === 'string' ? Number(proxy.port) : proxy.port;
      const port = typeof rawPort === 'number' && Number.isInteger(rawPort) && rawPort >= 1 && rawPort <= 65535
        ? rawPort
        : 0;
      if (!name || !server || !port || !type) continue;
      // A whitelisted protocol still needs its credentials: the core loads the
      // generated document as a whole, so one incomplete proxy drops every node.
      if (missingNodeCredential(proxy)) continue;
      if (reserved(name) || seenNames.has(name.toLowerCase())) continue;
      seenIds.add(id);
      seenNames.add(name.toLowerCase());
      out.push({ id, name, type, server, port, yaml: stringify({ ...proxy, name, type, server, port }) });
      continue;
    }
    const typed = sanitizeTypedNode(rec, id);
    if (!typed.node) continue;
    const node = typed.node;
    if (reserved(node.name) || seenNames.has(node.name.toLowerCase())) continue;
    seenIds.add(id);
    seenNames.add(node.name.toLowerCase());
    out.push(node);
  }
  return out;
}
function sanitizeSelectedNodes(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value !== 'string') continue;
    const name = key.trim();
    const node = value.trim();
    if (!name || !node || name.length > 128 || node.length > 256) continue;
    out[name] = node;
  }
  return out;
}

/**
 * Normalize `proxy` on every read. Missing mihomo fields take the shipped
 * defaults; junk subscriptions are dropped; `mode` stays `manual` unless the
 * file explicitly asks for mihomo (or sets `mihomo.enabled` with no mode).
 * Pure value cleaning — not a schema migration (ADR-0016 / ADR-0022).
 */
/**
 * Health-check / delay-test URL: http(s), hostful, no embedded credentials.
 * Junk falls back to the factory default rather than reaching the generated
 * config (the core would reject the whole document for one bad URL).
 */
function sanitizeTestUrl(raw: unknown): string {
  if (typeof raw !== 'string') return DEFAULT_MIHOMO_TEST_URL;
  const value = raw.trim();
  if (!value || value.length > 2048) return DEFAULT_MIHOMO_TEST_URL;
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return DEFAULT_MIHOMO_TEST_URL;
    if (!parsed.hostname || parsed.username || parsed.password) return DEFAULT_MIHOMO_TEST_URL;
    return value;
  } catch {
    return DEFAULT_MIHOMO_TEST_URL;
  }
}

const RULE_PROVIDER_BEHAVIORS = new Set<MihomoRuleProviderBehavior>(['domain', 'ipcidr', 'classical']);
const RULE_PROVIDER_FORMATS = new Set<MihomoRuleProviderFormat>(['mrs', 'yaml', 'text']);

function sanitizeRuleProviders(raw: unknown): MihomoRuleProvider[] {
  if (!Array.isArray(raw)) return [];
  const out: MihomoRuleProvider[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (out.length >= MIHOMO_RULE_PROVIDERS_MAX) break;
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === 'string' ? rec.id.trim() : '';
    // eslint-disable-next-line no-control-regex
    const name = typeof rec.name === 'string' ? rec.name.replace(/[\u0000-\u001f\u007f]/g, ' ').trim() : '';
    const url = typeof rec.url === 'string' ? rec.url.trim() : '';
    if (!SUBSCRIPTION_ID_RE.test(id) || !name) continue;
    // eslint-disable-next-line no-control-regex
    if (!url || url.length > 2048 || /[\u0000-\u001f\u007f]/.test(url)) continue;
    const key = id.toLowerCase();
    if (seen.has(key)) continue;
    try {
      const parsed = new URL(url);
      if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname) continue;
    } catch {
      continue;
    }
    const rawBehavior = typeof rec.behavior === 'string' ? rec.behavior.trim().toLowerCase() : 'domain';
    const rawFormat = typeof rec.format === 'string' ? rec.format.trim().toLowerCase() : 'yaml';
    const behavior: MihomoRuleProviderBehavior = RULE_PROVIDER_BEHAVIORS.has(rawBehavior as MihomoRuleProviderBehavior)
      ? rawBehavior as MihomoRuleProviderBehavior
      : 'domain';
    const format: MihomoRuleProviderFormat = RULE_PROVIDER_FORMATS.has(rawFormat as MihomoRuleProviderFormat)
      ? rawFormat as MihomoRuleProviderFormat
      : 'yaml';
    // mihomo refuses to load binary `.mrs` rule-sets with `classical` behavior.
    if (format === 'mrs' && behavior === 'classical') continue;
    seen.add(key);
    out.push({
      id,
      name: name.slice(0, 80),
      behavior,
      format,
      url,
      enabled: rec.enabled !== false,
    });
  }
  return out;
}

export function sanitizeProxyConfig(raw: unknown): ProxyConfig {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as ProxyConfig) : {};
  const mihomoRaw = src.mihomo && typeof src.mihomo === 'object' && !Array.isArray(src.mihomo) ? src.mihomo : {};
  // Legacy spelling 'manual' is read as 'url' (ADR-0016 additive rename, no
  // schemaVersion bump). Normalize before the inference so an explicit legacy
  // mode still wins over the mihomo.enabled mirror, exactly as 'url' does.
  // Widened to string: 'manual' is gone from the ProxyMode union but still
  // arrives from pre-amendment files.
  const storedMode: string | undefined = src.mode;
  const rawMode = storedMode === 'manual' ? 'url' : storedMode;
  const mode: ProxyMode = rawMode === 'mihomo' || (rawMode !== 'url' && mihomoRaw.enabled === true) ? 'mihomo' : 'url';
  const group = typeof mihomoRaw.selectedGroup === 'string' && MIHOMO_GROUP_NAME_RE.test(mihomoRaw.selectedGroup.trim())
    ? mihomoRaw.selectedGroup.trim()
    : DEFAULT_MIHOMO_GROUP;
  const subscriptions = sanitizeSubscriptions(mihomoRaw.subscriptions);
  // Group picker mode. Same whitelist discipline as `routingMode`: junk falls
  // back to the manual selector instead of reaching the generated config.
  const groupType: MihomoGroupType = sanitizeGroupType(mihomoRaw.groupType);
  const groupStrategy = sanitizeLoadBalanceStrategy(mihomoRaw.groupStrategy);
  // Existing manual nodes keep their name when a newly added custom group
  // tries to shadow one. Sanitize the nodes against the main group first, then
  // drop group candidates that collide with a surviving node — dropping the
  // node instead would silently erase an existing outbound definition.
  const manualNodes = sanitizeManualNodes(mihomoRaw.manualNodes, [group]);
  const manualNames = manualNodes.map((node) => node.name);
  const configuredSubIds = new Set(subscriptions.map((sub) => sub.id));
  const { groups, mainGroupGroups } = resolveMihomoGroupGraph({
    mainGroup: group,
    mainGroupType: groupType,
    rawMainGroupGroups: mihomoRaw.mainGroupGroups,
    rawGroups: mihomoRaw.groups,
    allowedSubscriptionIds: configuredSubIds,
    allSubscriptionIdsForReserved: configuredSubIds,
    manualNames,
    symbolicProxyMode: 'symbolic',
  });
  const secret = typeof mihomoRaw.controllerSecret === 'string' ? mihomoRaw.controllerSecret.trim().slice(0, 256) : '';
  const binaryPath = typeof mihomoRaw.binaryPath === 'string' ? mihomoRaw.binaryPath.trim().slice(0, 1024) : '';
  // mihomo's outbound mode. Whitelisted like every other field: anything else
  // falls back to 'rule' instead of reaching the generated config.
  const routingMode: MihomoRoutingMode = mihomoRaw.routingMode === 'global' || mihomoRaw.routingMode === 'direct'
    ? mihomoRaw.routingMode
    : 'rule';
  // Absent stays absent so the renderer applies the shipped default; a junk
  // value is dropped rather than pinned to a number the operator never chose
  // (both used to be materialized as 300, which also froze mihomo's default
  // into every saved file).
  const groupInterval = sanitizeGroupInterval(mihomoRaw.groupInterval);
  const groupTolerance = clampRange(mihomoRaw.groupTolerance, 0, MIHOMO_GROUP_TOLERANCE_MAX_MS, DEFAULT_MIHOMO_GROUP_TOLERANCE_MS);
  // A remembered pick belongs to the MANUAL selector only. Automatic modes
  // (`url-test` / `fallback` / `load-balance`) hand the choice to the core,
  // and restoring the pick would pin the group — so an automatic group keeps
  // no entry for its own group. Other groups' entries survive.
  const selectedNodes = sanitizeSelectedNodes(mihomoRaw.selectedNodes);
  if (isAutoGroupType(groupType)) delete selectedNodes[group];
  for (const custom of groups) {
    if (isAutoGroupType(custom.type)) delete selectedNodes[custom.name];
  }
  const dnsRaw = mihomoRaw.dns && typeof mihomoRaw.dns === 'object' && !Array.isArray(mihomoRaw.dns)
    ? mihomoRaw.dns
    : {};
  const rawSplitMode = dnsRaw.splitMode as string | undefined;
  const splitMode = sanitizeMihomoDnsSplitMode(rawSplitMode);
  const explicitEmptyCountry = Object.prototype.hasOwnProperty.call(dnsRaw, 'directCountry') && !dnsRaw.directCountry;
  const directCountry = explicitEmptyCountry
    ? undefined
    : (sanitizeMihomoDnsDirectCountry(dnsRaw.directCountry)
      ?? (rawSplitMode === 'cn-direct' || rawSplitMode === 'cn-fallback' ? 'CN' : undefined));
  const dns: MihomoDnsConfig = {
    // Default ON: upstream DNS rides the outbound so resolutions never touch
    // the local DNS path; only an explicit `false` opts into direct dialing.
    viaProxy: dnsRaw.viaProxy !== false,
    nameservers: sanitizeMihomoDnsNameservers(dnsRaw.nameservers),
    ...(dnsRaw.splitMode !== undefined || splitMode !== 'off' ? { splitMode } : {}),
    ...(dnsRaw.directNameservers !== undefined || splitMode !== 'off'
      ? { directNameservers: sanitizeMihomoDnsDirectNameservers(dnsRaw.directNameservers) }
      : {}),
    ...(directCountry !== undefined ? { directCountry } : {}),
  };
  const customGroupNames = groups.map((custom) => custom.name);
  const ruleProviders = sanitizeRuleProviders(mihomoRaw.ruleProviders);
  const matchTarget = mihomoRaw.matchTarget !== undefined
    ? canonicalRuleTarget(mihomoRaw.matchTarget, customGroupNames, manualNames)
    : undefined;
  const mihomo: MihomoConfig = {
    enabled: mode === 'mihomo',
    // Tri-state passthrough (see MihomoConfig.autoStart): only an explicit
    // boolean is written, so "absent" keeps meaning "follow the mode". Do not
    // materialize it — that would erase the difference between "never chosen"
    // and "stopped by hand".
    ...(typeof mihomoRaw.autoStart === 'boolean' ? { autoStart: mihomoRaw.autoStart } : {}),
    binaryPath,
    mixedPort: clampPort(mihomoRaw.mixedPort, DEFAULT_MIHOMO_MIXED_PORT),
    controllerPort: clampPort(mihomoRaw.controllerPort, DEFAULT_MIHOMO_CONTROLLER_PORT),
    controllerSecret: secret,
    subscriptions,
    testUrl: sanitizeTestUrl(mihomoRaw.testUrl),
    manualNodes,
    groups,
    selectedGroup: group,
    routingMode,
    groupType,
    ...(groupType === 'load-balance' ? { groupStrategy } : {}),
    ...(mainGroupGroups.length ? { mainGroupGroups } : {}),
    groupInterval,
    groupTolerance,
    // Seeded only while the key is ABSENT (never configured). An explicit list
    // — including the empty one the console writes after deleting every row —
    // is authoritative, so a deleted default never comes back on the next read.
    rules: mihomoRaw.rules === undefined
      ? MIHOMO_LAN_DIRECT_RULES.map((rule) => ({ ...rule }))
      : sanitizeCustomRules(mihomoRaw.rules, customGroupNames, manualNames, ruleProviders.map((item) => item.id)),
    ...(matchTarget ? { matchTarget } : {}),
    ...(mihomoRaw.ruleProviders !== undefined ? { ruleProviders } : {}),
    selectedNodes,
    dns,
  };
  return {
    enabled: src.enabled === true,
    mode,
    url: typeof src.url === 'string' ? src.url : DEFAULT_CONFIG.proxy?.url,
    ...(src.endpoints !== undefined ? { endpoints: sanitizeEndpoints(src.endpoints) } : {}),
    modelRules: src.modelRules !== undefined
      ? sanitizeModelEgressRules(src.modelRules)
      : modelRulesFromLists(src as unknown as Record<string, unknown>),
    hostRules: sanitizeHostEgressRules(src.hostRules),
    mihomo,
  };
}

/**
 * Deep-merge a proxy patch onto the stored section so a save that only
 * names `url` / `modelRules` cannot wipe subscriptions or the controller secret.
 * An explicit `subscriptions` / `manualNodes` / `groups` / `endpoints` / `modelRules` / `hostRules`
 * array or `selectedNodes` object replaces that field; omitting `mihomo` keeps
 * the stored sidecar section.
 */
export function mergeProxyConfig(current: ProxyConfig | undefined, incoming: ProxyConfig): ProxyConfig {
  const prev = current ?? {};
  const prevMihomo = prev.mihomo ?? {};
  const incomingMihomo = incoming.mihomo;
  const mihomo: MihomoConfig = {
    ...prevMihomo,
    ...(incomingMihomo ?? {}),
    subscriptions: incomingMihomo && Object.prototype.hasOwnProperty.call(incomingMihomo, 'subscriptions')
      ? incomingMihomo.subscriptions
      : prevMihomo.subscriptions,
    manualNodes: incomingMihomo && Object.prototype.hasOwnProperty.call(incomingMihomo, 'manualNodes')
      ? incomingMihomo.manualNodes
      : prevMihomo.manualNodes,
    groups: incomingMihomo && Object.prototype.hasOwnProperty.call(incomingMihomo, 'groups')
      ? incomingMihomo.groups
      : prevMihomo.groups,
    mainGroupGroups: incomingMihomo && Object.prototype.hasOwnProperty.call(incomingMihomo, 'mainGroupGroups')
      ? incomingMihomo.mainGroupGroups
      : prevMihomo.mainGroupGroups,
    groupStrategy: incomingMihomo && Object.prototype.hasOwnProperty.call(incomingMihomo, 'groupStrategy')
      ? incomingMihomo.groupStrategy
      : prevMihomo.groupStrategy,
    ruleProviders: incomingMihomo && Object.prototype.hasOwnProperty.call(incomingMihomo, 'ruleProviders')
      ? incomingMihomo.ruleProviders
      : prevMihomo.ruleProviders,
    matchTarget: incomingMihomo && Object.prototype.hasOwnProperty.call(incomingMihomo, 'matchTarget')
      ? incomingMihomo.matchTarget
      : prevMihomo.matchTarget,
    selectedNodes: incomingMihomo && Object.prototype.hasOwnProperty.call(incomingMihomo, 'selectedNodes')
      ? incomingMihomo.selectedNodes
      : prevMihomo.selectedNodes,
    dns: incomingMihomo && Object.prototype.hasOwnProperty.call(incomingMihomo, 'dns')
      ? {
          ...(prevMihomo.dns ?? {}),
          ...(incomingMihomo.dns ?? {}),
        }
      : prevMihomo.dns,
  };
  return sanitizeProxyConfig({
    ...prev,
    ...incoming,
    mihomo,
  });
}

export function loadConfig(configPath?: string): RouterConfig {
  const resolvedPath = getConfigPath(configPath);
  // Only the ACTIVE file's port is remembered (an explicit configPath is a
  // read of some other fixture/env and must not steer saveConfig's writes).
  if (configPath === undefined) _diskPort = undefined;
  if (fs.existsSync(resolvedPath)) {
    try {
      const raw = fs.readFileSync(resolvedPath, 'utf8');
      const parsed = parse(raw) as Record<string, any>;
      // STRICT schema contract (ADR-0016): the runtime only ever reads the
      // CURRENT disk schema. Older files are upgraded ON DISK at boot
      // (upgradeConfigFile) — never here; this read path has no migration.
      // A non-current version reaching this point means the boot upgrade did
      // not process this file (a hand-copied file, a test fixture) — the same
      // lenient fallback as a syntactically broken file applies (defaults +
      // one warn). `toRuntimeConfig` is the plain v1 disk→runtime expansion,
      // not a compat shim; retired-surface keys (rules/capture/flywheel/
      // providers/models/systemoneUpstreams) are unmapped and therefore
      // already absent — stale keys never re-persist on the next save.
      // Contract (ADR-0016): `schemaVersion` is the FIRST key of the file —
      // a human scanning the file must see the format version before
      // anything else. Writers always emit it first; a mispositioned key in
      // a hand-edited file loads (the version itself still gates) but draws
      // a one-shot order warning.
      const firstKey = Object.keys(parsed ?? {})[0];
      if (firstKey !== 'schemaVersion' && !_schemaOrderWarned) {
        _schemaOrderWarned = true;
        console.warn(
          `[Config] ${resolvedPath}: 'schemaVersion' should be the FIRST key of config.yaml ` +
            `(found '${firstKey ?? 'nothing'}' first). Move it to the top — the next gateway save will.`
        );
      }
      const fileVersion =
        typeof parsed?.schemaVersion === 'number' && Number.isInteger(parsed.schemaVersion)
          ? parsed.schemaVersion
          : 0;
      if (fileVersion !== SCHEMA_VERSION) {
        if (!_schemaVersionWarned) {
          _schemaVersionWarned = true;
          console.warn(
            `[Config] ${resolvedPath}: schemaVersion ${fileVersion} !== current ${SCHEMA_VERSION} — the boot-time ` +
              `config upgrade has not processed this file. Loading built-in defaults; restart the gateway to migrate.`
          );
        }
        return DEFAULT_CONFIG;
      }
      const flat = toRuntimeConfig(parsed as unknown as DiskConfig) as Record<string, any>;
      // Canonical strategy values at the read boundary: a hand-edited file (or
      // a config copied in without the boot upgrade) must not leak an unknown
      // or retired spelling into the runtime object — every consumer, and the
      // next save, reads one of the three strategies only (anything else is
      // the default `priority`).
      canonicalizeSelectionValues(flat);
      if (configPath === undefined) {
        _diskPort = typeof flat.port === 'number' && Number.isFinite(flat.port) ? flat.port : undefined;
      }
      warnIngressProxyRulesOnce(flat.ingressProxy, flat.proxy?.enabled === true);
      return {
        ...DEFAULT_CONFIG,
        ...flat,
        // Explicit PORT env is the bootstrap/deployment lever (same tier as
        // OCR_HOME): the desktop shell and the daemon restart flows pin the
        // listen port via env, so a config.yaml `port:` must NOT override it
        // (a CLI-first install's yaml would otherwise bind the desktop
        // sidecar onto the yaml port while the shell waits on its own).
        ...(process.env.PORT?.trim()
          ? { port: parseInt(process.env.PORT, 10) }
          : {}),
        // `role` (removed key-level RBAC — unrestricted is expressed by
        // simply not configuring modelAccess) is stripped so stale keys
        // don't get re-persisted on the next config save.
        apiKeys: (flat.apiKeys || DEFAULT_CONFIG.apiKeys).map(({ role: _role, ...k }: { role?: unknown; [k: string]: unknown }) => k),
        webAuth: sanitizeWebAuthInput(flat.webAuth),
        // Absent `tiers:` section → DEFAULT_CONFIG (each rung auto, four
        // empty member shells). An explicit `tiers: {}` stays `{}` (truthy)
        // and is resolved as manual empty pools. Otherwise each rung's
        // membershipMode is filled in when omitted. Cloned so a future
        // in-place edit cannot poison the module template.
        tiers: sanitizeTiersPriceLabels(withResolvedMembershipMode(flat.tiers || structuredClone(DEFAULT_CONFIG.tiers))),
        routing: sanitizeRoutingInput(flat.routing),
        fallback: { ...DEFAULT_CONFIG.fallback, ...flat.fallback },
        // Retired judge vendor keys (`provider` / `baseUrl` / `apiKey` — the
        // judge now calls a registered model over the System One protocol)
        // are stripped so stale values don't get re-persisted on the next
        // console save.
        judge: sanitizeJudgeInput(flat.judge),
        routeEntries: sanitizeRouteEntriesInput(flat.routeEntries),
        directives: sanitizeDirectivesInput(flat.directives),
        proxy: sanitizeProxyConfig(flat.proxy ?? DEFAULT_CONFIG.proxy),
        ingressProxy: resolveIngressProxyConfig(flat.ingressProxy),
        github: sanitizeGitHubConfig(flat.github),
        compression: {
          rtk: { ...DEFAULT_CONFIG.compression?.rtk, ...flat.compression?.rtk },
          headroom: { ...DEFAULT_CONFIG.compression?.headroom, ...flat.compression?.headroom },
          caveman: { ...DEFAULT_CONFIG.compression?.caveman, ...flat.compression?.caveman },
        },
        streaming: resolveStreamingConfig(flat.streaming),
        requestCapture: resolveRequestCapture(flat),
        // Same trust boundary as requestCapture/sessionSnapshots: a negative
        // maxTotalMB (or retentionDays) makes the trace sweep delete the ENTIRE
        // store, irreversibly. The console's number inputs admit negatives.
        tracePersist: resolveTracePersistConfig(flat),
        sessionSnapshots: resolveSessionSnapshots(flat),
        responsesChain: resolveResponsesChainConfig(flat),
        nativeChain: resolveNativeChainConfig(flat),
        circuitBreaker: resolveCircuitBreaker(flat),
        rateLimit: resolveRateLimit(flat),
        bodyLimits: resolveBodyLimits(flat),
        // Explicit false disables; absent / junk / true → shipped default ON.
        autoResyncFollowCatalogs: flat.autoResyncFollowCatalogs === false ? false : DEFAULT_AUTO_RESYNC_FOLLOW_CATALOGS,
        retry: resolveRetryConfig(flat),
        // RUNTIME carrier only — the disk value never maps; index.ts
        // assigns boot.models over this before registry construction.
        models: DEFAULT_CONFIG.models,
        combos: sanitizeCombos(flat.combos),
        clientProfileMemory: flat.clientProfileMemory || {},
        catalog: flat.catalog,
      };
    } catch (err) {
      console.warn(`[Config] Failed to parse ${resolvedPath}, falling back to defaults:`, err);
    }
  }
  return DEFAULT_CONFIG;
}

/**
 * Annotated default-config template: DEFAULT_CONFIG serialized through the
 * same self-documenting comment pipeline as saveConfig(). Single source of
 * truth for what a fresh config.yaml looks like — never a static example
 * file that would drift from DEFAULT_CONFIG / YAML_FIELD_COMMENTS.
 */
export function defaultConfigYaml(): string {
  // `models` is the RUNTIME carrier (index.ts assigns boot.models) — the
  // retired yaml surface must not reappear in the fresh-install template.
  const { models: _omitted, ...template } = DEFAULT_CONFIG;
  // `PORT` is a bootstrap lever (see saveConfig): a template written during a
  // PORT-fed boot (e.g. `bun run dev`) must still name the product default, or
  // that one boot's env value would silently become the env's permanent port.
  template.port = DEFAULT_GATEWAY_PORT;
  // Outbound client identity (ADR-0052). The template MATERIALISES the shipped
  // defaults for exactly the reason the v18→v19 migration does: the runtime has
  // NO fallback, so a fresh install (or a new environment) must not start with a
  // silently absent section — that would mean "strip nothing" with nothing on
  // disk to say so. Only the ON-DISK template is touched: DEFAULT_CONFIG stays
  // free of it, so an unreadable config still resolves to "strip nothing"
  // rather than a hidden runtime default.
  template.clientIdentity = {
    stripRequestHeaders: [...DEFAULT_STRIP_REQUEST_HEADERS],
    appendRequestHeaders: [...DEFAULT_APPEND_REQUEST_HEADERS],
  };
  // ZERO-COMMENT disk contract (ADR-0016): config.yaml carries values only —
  // field comments are console-rendered on demand (see comments-zh/en.ts).
  return stringify({ schemaVersion: SCHEMA_VERSION, ...toDiskConfig(template) });
}

/**
 * First-boot template initialization: when the active environment has no
 * config.yaml yet, write the annotated default template to disk so a fresh
 * install starts with a self-documenting file instead of silent in-memory
 * defaults plus an empty raw-YAML editor. Idempotent — an existing file is
 * never touched; write failures only warn (the gateway can run purely on
 * in-memory defaults). Called once at gateway boot, deliberately NOT inside
 * loadConfig (which runs on auth hot paths and in tests: no write side
 * effects on a read function).
 */
export function ensureDefaultConfigFile(): { created: boolean; path: string } {
  const configPath = getConfigPath();
  // Every env needs its tree (state dirs + env.json) before the first write
  // lands in it — the bootstrap `default` included. Idempotent.
  try {
    ensureEnvScaffold(resolveEnvName());
  } catch (err: any) {
    console.warn(`[Config] Could not scaffold the environment tree for ${configPath}: ${err.message}`);
  }
  if (fs.existsSync(configPath)) return { created: false, path: configPath };
  try {
    fs.writeFileSync(configPath, defaultConfigYaml(), 'utf8');
    return { created: true, path: configPath };
  } catch (err: any) {
    console.warn(`[Config] Could not write default config template to ${configPath}: ${err.message}`);
    return { created: false, path: configPath };
  }
}

/**
 * Per-version config snapshot (`config.yaml.v<n>`): the file as some build
 * wrote it, before a LATER build rewrote it. `upgradeConfigFile` leaves one
 * behind on every schema upgrade, and every successful save refreshes the
 * PREVIOUS version's file (the downgrade shadow) — together they make a
 * downgrade recoverable: an older build that meets a newer file restores the
 * newest snapshot it itself understands instead of being bricked by the
 * version gate.
 */
export function configSnapshotPath(version: number, configPath = getConfigPath()): string {
  return `${configPath}.v${version}`;
}

let _shadowDroppedWarned = false;
let _shadowWriteWarned = false;

/**
 * Downgrade shadow (ADR-0016 §2): project the CURRENT disk shape onto the
 * immediately previous schema and keep it in `config.yaml.v<current-1>`. Runs
 * after every successful save and at boot, so a one-version downgrade
 * restores the config the operator last saved — not the bytes captured at
 * upgrade time. The projection is the previous version's own layout table
 * (`projectDiskToPreviousVersion`) plus any step-owned value back-projection
 * (`Migration.projectBack`) — never an inverse migration. Paths the older
 * schema has no row for cannot enter that file; they are named once and remain
 * in the newer file and its snapshot.
 */
function writeDowngradeShadow(configPath: string, disk: Record<string, unknown>): void {
  try {
    const projected = projectDiskToPreviousVersion(disk);
    if (!projected) {
      if (!_shadowDroppedWarned) {
        _shadowDroppedWarned = true;
        console.warn(`[Config] Cannot safely project this proxy configuration to schemaVersion ${SCHEMA_VERSION - 1}; a downgrade can only restore an older snapshot, which may be out of date.`);
      }
      return;
    }
    const target = configSnapshotPath(projected.version, configPath);
    const body = stringify(projected.disk);
    try {
      if (fs.readFileSync(target, 'utf8') === body) return;
    } catch {
      /* no shadow yet */
    }
    const temp = `${target}.tmp`;
    fs.writeFileSync(temp, body, 'utf8');
    fs.renameSync(temp, target);
    if (!_shadowDroppedWarned && projected.dropped.length > 0) {
      _shadowDroppedWarned = true;
      console.warn(
        `[Config] ${target}: downgrade shadow cannot express ${projected.dropped.join(', ')} ` +
          `(schemaVersion ${SCHEMA_VERSION} only) — those values live only in the newer file.`
      );
    }
  } catch (err: any) {
    if (!_shadowWriteWarned) {
      _shadowWriteWarned = true;
      console.warn(`[Config] Could not write the downgrade shadow next to ${configPath}: ${err.message}`);
    }
  }
}

/**
 * Carry-forward source: `config.yaml.v<current>` — the file a newer build
 * left behind when this one took over. Only a file that declares the CURRENT
 * version is a valid source; anything else is not this build's own shape.
 */
function carryForwardFromNewerSnapshot(configPath: string, disk: Record<string, unknown>): string[] {
  try {
    const snapshot: unknown = parse(fs.readFileSync(configSnapshotPath(SCHEMA_VERSION, configPath), 'utf8'));
    if (snapshot === null || typeof snapshot !== 'object' || Array.isArray(snapshot)) return [];
    if (!('schemaVersion' in snapshot) || snapshot.schemaVersion !== SCHEMA_VERSION) return [];
    const record = snapshot as Record<string, unknown>;
    return carryForwardFromPreviousSnapshot(disk, SCHEMA_VERSION - 1, record);
  } catch {
    return []; // absent or corrupt: nothing to carry
  }
}

export interface ConfigUpgradeResult {
  migrated: boolean;
  fromVersion: number;
  /** Set when a file from a NEWER build was replaced by a supported snapshot. */
  recoveredFrom?: number;
}

interface RestoredSnapshot {
  version: number;
  migration: MigrationResult;
}

/**
 * Downgrade recovery: swap in the newest per-version snapshot this build can
 * load, preserving the unreadable newer file as the snapshot for ITS version.
 * A candidate must parse, declare a version <= SCHEMA_VERSION, and its
 * declared version must agree with the filename (a mislabelled copy is not a
 * recovery source). Returns null when nothing can be recovered — the caller
 * then keeps the fail-fast boot error.
 */
function restoreSupportedSnapshot(configPath: string, newerVersion: number): RestoredSnapshot | null {
  for (let v = SCHEMA_VERSION; v >= 0; v--) {
    const candidate = configSnapshotPath(v, configPath);
    if (!fs.existsSync(candidate)) continue;
    let snapshot: unknown;
    try {
      snapshot = parse(fs.readFileSync(candidate, 'utf8'));
    } catch {
      continue; // unreadable snapshot — try the next older one
    }
    const migration = migrateConfig(snapshot);
    if (migration.tooNew || migration.fromVersion !== v) continue;
    // Keep the unreadable newer file as the snapshot for ITS version, so a
    // later upgrade can still reach the values the operator wrote there.
    try {
      fs.copyFileSync(configPath, configSnapshotPath(newerVersion, configPath));
    } catch {
      /* best effort: the restore never depends on this copy */
    }
    fs.copyFileSync(candidate, configPath);
    return { version: v, migration };
  }
  return null;
}

/**
 * Boot-time config schema upgrade (ADR-0016): the ONE place a legacy/older
 * config.yaml is migrated. Runs before the first loadConfig of the process;
 * on success the on-disk file IS the current schema — the runtime read path
 * (loadConfig) never migrates, it only asserts the version.
 *   - file version < current  → migrate the chain, rewrite in place
 *     (`config.yaml.v<n>` snapshot of the pre-upgrade file plus a `.bak`
 *     snapshot — the raw page's rollback promise), warn the change list once.
 *   - file version > current  → restore the newest `config.yaml.v<n>` snapshot
 *     with n <= SCHEMA_VERSION (downgrade recovery: the newer file is kept as
 *     its own version's snapshot and the operator is warned that changes made
 *     by the newer build are not in the restored file). With no recoverable
 *     snapshot the boot still fails ("upgrade OCR") — never a silent fallback;
 *     an older build cannot invent the semantics of a newer schema.
 *   - every successful save refreshes `config.yaml.v<SCHEMA_VERSION-1>` (the
 *     downgrade shadow, see `writeDowngradeShadow`), so a one-version
 *     downgrade restores the last saved values rather than upgrade-time bytes.
 * Idempotent: a current-version file is untouched.
 */
/**
 * Boot-time READ-ONLY check for the outbound identity policy (ADR-0052).
 *
 * The runtime has no fallback by design, so an absent section means "forward
 * every client header" — and until now that state was SILENT. Three ways to
 * get there: a hand-edited `upstream` node the v18→v19 step refuses to touch,
 * a file already at the current schema that never carried the section, or a
 * section that is not a mapping. None of them is repaired here: writing
 * defaults at boot would resurrect a policy an operator deliberately removed
 * ("delete the key = strip nothing" is a documented, intentional state). What
 * this does is make the hole VISIBLE: it warns on every boot while the hole
 * persists, and never rewrites the file to heal it.
 *
 * Keeping the section with EMPTY lists is the explicit "off" spelling and
 * silences the warning — silence is a choice, absence is an accident.
 */
function warnIfClientIdentityMissing(configPath: string, disk: Record<string, unknown>): void {
  const upstream = disk.upstream;
  if (upstream !== undefined && (upstream === null || typeof upstream !== 'object' || Array.isArray(upstream))) {
    console.warn(
      `[Config] ${configPath}: \`upstream\` is not a mapping, so \`upstream.clientIdentity\` could not be materialised — ` +
        `the gateway forwards EVERY client request header upstream. Repair the node, or set the policy in the console ` +
        `(Settings -> Client identity (outbound)).`
    );
    return;
  }
  const section = (upstream as Record<string, unknown> | undefined)?.clientIdentity;
  if (section === undefined) {
    console.warn(
      `[Config] ${configPath}: \`upstream.clientIdentity\` is absent — the gateway forwards EVERY client request header ` +
        `upstream (there is no runtime fallback by design). If that is deliberate, keep the section with empty lists to ` +
        `silence this; otherwise set it in the console (Settings -> Client identity (outbound)).`
    );
    return;
  }
  if (section === null || typeof section !== 'object' || Array.isArray(section)) {
    console.warn(
      `[Config] ${configPath}: \`upstream.clientIdentity\` is not a mapping — no request header is stripped or appended. ` +
        `Fix it in the console (Settings -> Client identity (outbound)).`
    );
  }
}

export function upgradeConfigFile(): ConfigUpgradeResult {
  const configPath = getConfigPath();
  if (!fs.existsSync(configPath)) return { migrated: false, fromVersion: SCHEMA_VERSION };
  let parsed: unknown;
  try {
    parsed = parse(fs.readFileSync(configPath, 'utf8'));
  } catch {
    // Syntax errors are loadConfig's lenient tier — not an upgrade concern.
    return { migrated: false, fromVersion: SCHEMA_VERSION };
  }
  let migration = migrateConfig(parsed);
  let recoveredFrom: number | undefined;
  if (migration.tooNew) {
    const newerVersion = migration.fromVersion;
    const restored = restoreSupportedSnapshot(configPath, newerVersion);
    if (!restored) {
      throw new Error(
        `config.yaml schemaVersion ${newerVersion} is NEWER than this build supports (current ${SCHEMA_VERSION}). ` +
          `Upgrade OmniCellRouter, or restore a snapshot this build can read ` +
          `(${configSnapshotPath(SCHEMA_VERSION, configPath)} or another config.yaml.v<n> with n <= ${SCHEMA_VERSION}) — ` +
          `refusing to start with a newer schema.`
      );
    }
    recoveredFrom = newerVersion;
    migration = restored.migration;
    console.warn(
      `[Config] ${configPath}: schemaVersion ${newerVersion} is newer than this build supports (${SCHEMA_VERSION}) — ` +
        `restored ${configSnapshotPath(restored.version, configPath)} (schemaVersion ${restored.version}). ` +
        `The newer file is kept as ${configSnapshotPath(newerVersion, configPath)}; ` +
        `configuration changes made by the newer build are NOT in the restored file.`
    );
  }
  const { disk, fromVersion, warnings } = migration;
  // Covers every branch below (current-version file, migrated file, restored
  // downgrade snapshot): the section is never written here, only reported.
  warnIfClientIdentityMissing(configPath, disk as Record<string, unknown>);
  if (fromVersion === SCHEMA_VERSION) {
    // Current file (including a just-restored downgrade snapshot): refresh
    // the previous version's shadow so a later downgrade starts from what
    // this build last saw, not from an upgrade-time capture.
    writeDowngradeShadow(configPath, disk as Record<string, unknown>);
    return recoveredFrom === undefined
      ? { migrated: false, fromVersion }
      : { migrated: true, fromVersion, recoveredFrom };
  }
  // Round trip back from the immediate predecessor: the fields that version
  // could not express are still in `config.yaml.v<current>` from the
  // downgrade, so return them to the upgraded file. A deeper source is
  // skipped (its layout differs semantically, see the helper).
  if (fromVersion === SCHEMA_VERSION - 1) {
    const carried = carryForwardFromNewerSnapshot(configPath, disk as Record<string, unknown>);
    if (carried.length > 0) {
      console.warn(
        `[Config] ${configPath}: carried ${carried.join(', ')} forward from ` +
          `${configSnapshotPath(SCHEMA_VERSION, configPath)} (a v${fromVersion} file cannot express them).`
      );
    }
  }
  try {
    try {
      fs.copyFileSync(configPath, configSnapshotPath(fromVersion, configPath));
    } catch {
      /* best effort: the upgrade itself must not depend on the snapshot */
    }
    fs.copyFileSync(configPath, `${configPath}.bak`);
    fs.writeFileSync(configPath, stringify(disk), 'utf8');
    // A one-hop upgrade already captured the exact previous-version file
    // above; a multi-hop jump additionally materialises the intermediate
    // version so a downgrade by one still lands on readable, current values.
    if (fromVersion !== SCHEMA_VERSION - 1) writeDowngradeShadow(configPath, disk as Record<string, unknown>);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // Rewrite failure must not brick the boot: loadConfig will see the old
    // version and fall back to defaults with its own warn (same tier as a
    // broken file), and the next boot retries the upgrade.
    console.warn(`[Config] Could not rewrite ${configPath} at schemaVersion ${SCHEMA_VERSION}: ${message}`);
    return recoveredFrom === undefined
      ? { migrated: false, fromVersion }
      : { migrated: true, fromVersion, recoveredFrom };
  }
  if (warnings.length > 0) {
    console.warn(`[Config] ${configPath}: config schema upgraded v${fromVersion} → v${SCHEMA_VERSION}:`);
    for (const w of warnings) console.warn(`  - ${w}`);
  }
  return recoveredFrom === undefined
    ? { migrated: true, fromVersion }
    : { migrated: true, fromVersion, recoveredFrom };
}

export function getRawConfig(): string {
  const configPath = getConfigPath();
  if (fs.existsSync(configPath)) {
    return fs.readFileSync(configPath, 'utf8');
  }
  // No file yet — return the annotated default template so the raw-YAML
  // editor starts from a self-documenting draft; saving it creates the file.
  return defaultConfigYaml();
}

export function saveRawConfig(yamlContent: string): { success: boolean; error?: string } {
  const configPath = getConfigPath();
  try {
    const parsed = parse(yamlContent);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { success: false, error: 'YAML must define an object configuration' };
    }
    // Writers ALWAYS emit the CURRENT schema (ADR-0016): a raw save of an
    // older-format draft (or a hand-copied file pasted into the editor) is
    // migrated + regrouped before it touches disk — annotation comments
    // replace the draft's, matching every other save path. A draft targeting
    // a NEWER schema is refused ("upgrade OCR"). A config.yaml.bak snapshot
    // precedes every overwrite — the raw page's own copy (yaml.desc /
    // savedNotice) promises this backup; keeping the promise true gives
    // hand-edits a manual rollback path (loadConfig itself never rejects: a
    // semantically wrong but syntactically valid file loads leniently, so
    // the .bak is the only undo a raw save ever has).
    const { disk, tooNew, fromVersion, warnings } = migrateConfig(parsed);
    if (tooNew) {
      return {
        success: false,
        error: `config schemaVersion ${fromVersion} is newer than this build supports (current ${SCHEMA_VERSION}) — upgrade OmniCellRouter`,
      };
    }
    // Canonical strategy values at the raw-save boundary: a hand-pasted unknown
    // or retired spelling on an otherwise current-version draft would otherwise
    // be written back verbatim (migrateConfig is a no-op for a current-version
    // file). A change forces the canonical regroup write below.
    const canonicalizedSelection = canonicalizeSelectionValues(disk.routing);
    // Same write-boundary rule for breaker trip scopes: a current-version
    // draft carrying a retired legacy alias (`'pair'` or `'credential'`) must
    // not be written back verbatim (a change forces the canonical regroup write below).
    const canonicalizedBreakerScopes = canonicalizeDiskCircuitBreakerScopes(disk as Record<string, unknown>);
    const rawTiers = (disk.routing as { tiers?: unknown } | undefined)?.tiers;
    const modeError = invalidMembershipModeError(
      rawTiers && typeof rawTiers === 'object' && !Array.isArray(rawTiers) ? rawTiers as TiersConfig : undefined,
    );
    if (modeError) return { success: false, error: modeError };
    // Price-label lists are normalized at the write boundary too (ADR-0003
    // §2): a malformed table or stale label reference must not be written back
    // verbatim. A change forces the canonical regroup write below.
    let canonicalizedPriceLabels = false;
    if (rawTiers && typeof rawTiers === 'object' && !Array.isArray(rawTiers)) {
      const clean = sanitizeTiersPriceLabels(rawTiers as TiersConfig);
      const orderError = priceLabelOrderError(clean.priceLabels);
      if (orderError) return { success: false, error: orderError };
      if (JSON.stringify(clean) !== JSON.stringify(rawTiers)) {
        (disk.routing as { tiers?: unknown }).tiers = clean;
        canonicalizedPriceLabels = true;
      }
    }
    const parsedGitHub = parseGitHubMirrors(
      (disk.github as { mirrors?: unknown } | undefined)?.mirrors,
    );
    if (parsedGitHub.rejected.length > 0) {
      return {
        success: false,
        error: `github.mirrors must be HTTPS prefixes or {url} templates without credentials (rejected: ${parsedGitHub.rejected.slice(0, 3).join(', ')})`,
      };
    }
    const diskRec = disk as unknown as { ingressProxy?: unknown; proxy?: unknown };
    // Normalize the proxy section first: raw YAML legitimately omits defaulted
    // keys (e.g. `mihomo.mixedPort`), and validation must judge the effective
    // endpoint, not the literal subset the operator typed.
    const forwardError = validateIngressForward(diskRec.ingressProxy, sanitizeProxyConfig(diskRec.proxy));
    if (forwardError) return { success: false, error: forwardError };
    if (fs.existsSync(configPath)) {
      fs.copyFileSync(configPath, `${configPath}.bak`);
    }
    // schemaVersion is machine-managed (ADR-0016): the operator can misplace
    // it, never lose it. A verbatim write is only allowed when the version key
    // is BOTH current AND the first key; anything else goes through the
    // canonical regroup, which rewrites it first with the current version.
    const firstIsVersion = parsed.schemaVersion === SCHEMA_VERSION && Object.keys(parsed)[0] === 'schemaVersion';
    const writeVerbatim =
      fromVersion === SCHEMA_VERSION && firstIsVersion && !canonicalizedSelection && !canonicalizedBreakerScopes && !canonicalizedPriceLabels;
    fs.writeFileSync(configPath, writeVerbatim ? yamlContent : stringify(disk), 'utf8');
    writeDowngradeShadow(configPath, disk as Record<string, unknown>);
    if (warnings.length > 0) {
      console.warn(`[Config] ${configPath}: draft upgraded v${fromVersion} → v${SCHEMA_VERSION}:`);
      for (const w of warnings) console.warn(`  - ${w}`);
    }
    // credentials overlay AND the limiter rule table through the SAME routine as
    // saveConfig (the pre-fix here left the live snapshot stale — the YAML
    // editor violated the module's own hot-apply promise).
    syncRuntimeAuthView(loadConfig());
    return { success: true };
  } catch (err: any) {
    return { success: false, error: err.message };
  }
}

/**
 * Single sync routine for BOTH writers (saveConfig / saveRawConfig): the
 * module docstring above registerRuntimeConfigRef promises "a key edited via
 * the UI OR THE YAML EDITOR" follows immediately — refreshing apiKeys/webAuth
 * (the auth views), the credentials rate-limit overlay (withCredentialHealth badge),
 * the rateLimit grace knob (read boot-snapshot-first per request) and the
 * limiter rule table together is what makes that promise true for every save
 * path, not just the visual one.
 */
function syncRuntimeAuthView(fresh: RouterConfig): void {
  const live = getRuntimeConfigRef();
  if (live) {
    live.apiKeys = fresh.apiKeys;
    live.webAuth = fresh.webAuth;
    live.credentials = fresh.credentials;
    // quotaProbes/quota ride the SAME routine (iron rule: a raw-YAML
    // save must never leave the runtime view stale): the prober reads its
    // entry set off the live ref on every reloadConfig(), and the console
    // quota panel reads rejected/coverage state from it.
    live.quotaProbes = fresh.quotaProbes;
    live.quota = fresh.quota;
    // rateLimit (inbound grace) too: resolveActiveAuthConfig reads the boot
    // snapshot FIRST (`config.rateLimit?.inboundGraceMs ?? disk…` — the disk
    // timer never fires because loadConfig always resolves the section), so
    // without this line the grace knob would silently ignore every save.
    live.rateLimit = fresh.rateLimit;
    // judge / routing / systemone hot-apply too (per-request reads only —
    // the judge resolves model/timeout/effortDecision per evaluate, the mode
    // lever per processInternal, the System One defaultModel per decision):
    // the /auto page's "restart to apply" era is over for everything it edits.
    // Sections with boot-time consumers (models, tiers bootstrap, plugin
    // streams) deliberately stay restart-only.
    live.judge = fresh.judge;
    live.routing = fresh.routing;
    live.systemone = fresh.systemone;
    // streaming too: both axes are read PER REQUEST (surfaces/chat-pipeline.ts
    // for the client shape, the orchestrator for the provider transport), so
    // only the WIRE capability (which providers implement createStream) is
    // boot-fixed. The pipeline gate is re-seeded by the save handlers.
    live.streaming = fresh.streaming;
    // ingressProxy too — the MITM rule table and admission gate read the live
    // boot snapshot per request, so a save must land here or the console's
    // "takes effect immediately" promise is false.
    live.ingressProxy = fresh.ingressProxy;
    // proxy policy is hot-applied (initProxyConfig on the save path). Keep
    // the boot snapshot on the same object so a later reader of the live
    // ref does not keep the pre-save endpoint.
    live.proxy = fresh.proxy;
    live.github = fresh.github;
    // Outbound identity policy too: applyOutboundIdentity reads the live ref on
    // EVERY upstream dial, so a save that skipped this line would keep shaping
    // headers with the boot rules until the next restart.
    live.clientIdentity = fresh.clientIdentity;
    live.responsesChain = fresh.responsesChain;
    live.nativeChain = fresh.nativeChain;
    live.retry = fresh.retry;
    live.circuitBreaker = fresh.circuitBreaker;
    live.fallback = fresh.fallback;
    live.compression = fresh.compression;
    live.session = fresh.session;
    live.routeEntries = fresh.routeEntries;
    live.directives = fresh.directives;
    live.requestCapture = fresh.requestCapture;
    live.sessionSnapshots = fresh.sessionSnapshots;
    live.tiers = fresh.tiers;
    live.combos = fresh.combos;
  }
  // Anonymous GitHub mirrors are read per call through the module snapshot, so
  // a save (visual or raw) must refresh it with the other hot knobs.
  configureGitHubMirrors(fresh.github?.mirrors);
  getRateLimiter().reload(fresh);
  // Rebuild the effective quota plan right after the ref sync (the prober
  // reads cfg.quotaProbes through the same live ref).
  getQuotaProber()?.reloadConfig();
}

export function saveConfig(newConfig: Partial<RouterConfig>): { success: boolean; error?: string } {
  const configPath = getConfigPath();
  try {
    const current = loadConfig();
    // Retired surfaces never re-persist: a stale client (or a hand-built PUT)
    // must not resurrect the removed hand-written `providers[]` section
    // (ADR-0010 — loadConfig already strips it on the read path).
    const bodyRest: Partial<RouterConfig> = { ...newConfig };
    delete (bodyRest as Record<string, unknown>).providers; // retired surface — never re-persists (ADR-0010)
    delete (bodyRest as Record<string, unknown>).models; // runtime carrier only (index.ts assigns boot.models) — never re-persists
    delete (bodyRest as Record<string, unknown>).systemoneUpstreams; // retired native-systemone surface — never re-persists
    if (bodyRest.requestCapture && typeof bodyRest.requestCapture === 'object') {
      // Retired requestCapture.systemone two-gate subtree — never re-persists
      // (a stale client PUT must not resurrect the removed switches).
      delete (bodyRest.requestCapture as Record<string, unknown>).systemone;
    }
    const merged = { ...current, ...bodyRest };
    if (bodyRest.proxy && typeof bodyRest.proxy === 'object') {
      merged.proxy = mergeProxyConfig(current.proxy, bodyRest.proxy);
    }
    const parsedGitHub = parseGitHubMirrors(
      (merged.github as { mirrors?: unknown } | undefined)?.mirrors,
    );
    if (parsedGitHub.rejected.length > 0) {
      return {
        success: false,
        error: `github.mirrors must be HTTPS prefixes or {url} templates without credentials (rejected: ${parsedGitHub.rejected.slice(0, 3).join(', ')})`,
      };
    }
    merged.github = { mirrors: parsedGitHub.mirrors };
    const forwardError = validateIngressForward(merged.ingressProxy, merged.proxy);
    if (forwardError) return { success: false, error: forwardError };
    // `PORT` is a bootstrap lever, never a file value (see _diskPort): a save
    // that does not itself name a port keeps the file's own value, so a dev
    // boot's env port cannot relocate an installed gateway on its next restart.
    // A file that names no port must stay port-less — deleting the key lets the
    // next boot re-derive it (PORT or DEFAULT_GATEWAY_PORT) instead of freezing
    // this boot's env value into the file.
    if (process.env.PORT?.trim() && bodyRest.port === undefined) {
      if (_diskPort !== undefined) merged.port = _diskPort;
      else delete (merged as Record<string, unknown>).port;
    }
    // `current` comes from loadConfig(): the retired surfaces and the models
    // runtime carrier are already stripped to [] — do not persist empty
    // retired keys into the file (defaultConfigYaml omits them too).
    delete (merged as Record<string, unknown>).models;
    delete (merged as Record<string, unknown>).providers;
    delete (merged as Record<string, unknown>).systemoneUpstreams;
    // webAuth passwordHash preservation: GET /api/admin/config strips the
    // hash, so UI round-trips (SettingsPage saveConfig(config)) would erase
    // it — re-attach the stored hash whenever the incoming payload lacks one.
    if (merged.webAuth && current.webAuth?.passwordHash && !merged.webAuth.passwordHash) {
      merged.webAuth = { ...merged.webAuth, passwordHash: current.webAuth.passwordHash };
    }
    merged.webAuth = sanitizeWebAuthInput(merged.webAuth);
    // Canonical strategy values at the WRITE boundary: a stale console tab (or a
    // hand-built PUT) that still posts an unknown/retired spelling must never
    // reach disk — it resolves to the default `priority`.
    canonicalizeSelectionValues(merged);
    // Breaker trip scopes share the same write-boundary rule: a stale console
    // tab or hand-built PUT must never persist retired legacy aliases (`'pair'`,
    // `'credential'`).
    canonicalizeCircuitBreakerNode(merged.circuitBreaker);
    // `routing.effortFallback` (schema v17) is ladder-validated on read; a
    // hand-built PUT or a stale tab must not persist an out-of-ladder value
    // (ADR-0011). Same write-boundary rule as the selection spellings above.
    merged.routing = sanitizeRoutingInput(merged.routing);
    // Retry bounds at the WRITE boundary: the same clamp the load path applies
    // (a stale console tab or hand-built PUT must not persist an unknown or
    // retired key — `retry.failover.maxAttempts` is retired by schema v26).
    merged.retry = resolveRetryConfig(merged);
    // Runtime-projection-only rule fields never reach disk: `exact` is derived
    // by markExactFullIds / combo expansion at commit time, so a stale console
    // tab (or a hand-built PUT) that echoes committed rules back must not
    // freeze it into the file. Strip it here, next to the other write-boundary
    // sanitizers.
    if (merged.tiers) {
      const modeError = invalidMembershipModeError(bodyRest.tiers ?? merged.tiers);
      if (modeError) return { success: false, error: modeError };
      // A tiers write that names only some rungs keeps the others. Filling
      // the gaps from the auto default would silently rebuild pools the
      // operator did not edit — including turning explicit `{}` into auto.
      const incoming = bodyRest.tiers ?? merged.tiers;
      const nextTiers = bodyRest.tiers
        ? completeTiersForWrite(incoming, current.tiers)
        : withResolvedMembershipMode({ ...merged.tiers });
      for (const tier of MEMBER_TIER_ORDER) {
        const policy = nextTiers[tier];
        if (policy && Array.isArray(policy.members)) {
          nextTiers[tier] = {
            ...policy,
            members: policy.members.map((rule: TierMemberRule): TierMemberRule => {
              if (rule.exact === undefined) return rule;
              const clean: TierMemberRule = { pattern: rule.pattern };
              if (rule.weight !== undefined) clean.weight = rule.weight;
              if (rule.effortMap !== undefined) clean.effortMap = rule.effortMap;
              return clean;
            }),
          };
        }
      }
      const cleanTiers = sanitizeTiersPriceLabels(nextTiers);
      const orderError = priceLabelOrderError(cleanTiers.priceLabels);
      if (orderError) return { success: false, error: orderError };
      merged.tiers = cleanTiers;
    }
    // A combo member's `effortMap` is the same trust boundary as a tier
    // member rule's table: a hand-built PUT / stale console tab must never
    // persist an out-of-ladder translation (or an empty `{}` that would read
    // as a table rather than passthrough). Mirrors the load-path
    // `sanitizeCombos` (per member) and drops any stale combo-level table.
    merged.combos = sanitizeCombos(merged.combos);
    if (bodyRest.responsesChain !== undefined) {
      merged.responsesChain = resolveResponsesChainConfig(merged);
    }
    if (bodyRest.nativeChain !== undefined) {
      merged.nativeChain = resolveNativeChainConfig(merged);
    }
    // One-step undo for EVERY save, not just the raw-page editor: a sanitizer
    // regression once dropped a whole section and the console save persisted
    // the loss with no previous file to restore. Best effort — an absent file
    // (first boot) simply has nothing to back up.
    try {
      fs.copyFileSync(configPath, `${configPath}.bak`);
    } catch {
      /* first write or read-only filesystem */
    }
    // Writers ALWAYS emit the CURRENT schema: the flat runtime merge is
    // regrouped through the single mapping table before serialization
    // (ADR-0016 — a save upgrades the file; the previous version's shadow is
    // refreshed, never loaded). ZERO-COMMENT disk contract: values only —
    // comments are console-rendered on demand from comments-zh.ts /
    // comments-en.ts.
    const disk = { schemaVersion: SCHEMA_VERSION, ...toDiskConfig(merged) };
    fs.writeFileSync(configPath, stringify(disk), 'utf8');
    writeDowngradeShadow(configPath, disk);
    // Single sync routine for both writers (see syncRuntimeAuthRef doc): the
    // running gateway's key snapshot, the credentials overlay and the limiter
    // rule table follow every save (key CRUD, visual editor, raw YAML — all
    // writers pass through here); windows survive unchanged constraints.
    syncRuntimeAuthView(merged);
    return { success: true };
  } catch (err: any) {
    return { success: false, error: err.message };
  }
}

// ─── YAML comment annotation ────────────────────────────────────────────────
// loadConfig() parses config.yaml into a plain object, so hand-written comments
// are lost on every visual-config save. saveConfig() therefore re-attaches
// per-field comments from the map below before writing, keeping the on-disk
// file self-documenting. saveRawConfig() writes user YAML verbatim and keeps
// whatever comments the user typed.

