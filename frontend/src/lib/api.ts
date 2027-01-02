import type { Lang } from '../i18n/types';
import type { PriceLabel } from './defaults';
import type { ReasoningEffort } from './effort';
import type { SelectionStrategy } from './selection';

/** Credential methods a plugin's connect card may offer (backend PluginAuthType). */
export type PluginAuthType = 'none' | 'webLogin' | 'key';

export interface ProjectItem {
  id: string;
  name: string;
  path: string;
  createdAt: string;
  updatedAt: string;
}

export interface ProjectsResponse {
  status: 'ok';
  activeId: string | null;
  projects: ProjectItem[];
}

/** One checkout git reports for a project's repository (backend WorktreeEntry). */
export interface WorktreeItem {
  path: string;
  name: string;
  branch?: string;
  head?: string;
  main: boolean;
  bare?: boolean;
  detached?: boolean;
  locked?: boolean;
  prunable?: boolean;
}

export interface WorktreesResponse {
  status: 'ok';
  isGitRepo: boolean;
  error?: string;
  root?: string;
  worktrees: WorktreeItem[];
}

export interface ProjectBranchItem {
  name: string;
  current: boolean;
}

// Mirrors backend FinOpsStats (backend/src/metrics/finops-tracker.ts getStats)
export interface GatewayMetrics {
  totalRequests: number;
  fallbackCount: number;
  tierDistribution: {
    lite: { count: number; pct: number };
    plus: { count: number; pct: number };
    pro: { count: number; pct: number };
    ultra: { count: number; pct: number };
  };
  tokens: {
    totalInputTokens: number;
    totalCachedTokens: number;
    totalOutputTokens: number;
    totalReasoningTokens: number;
  };
  latency: {
    avgMs: number;
    liteAvgMs: number;
    plusAvgMs: number;
    proAvgMs: number;
    ultraAvgMs: number;
  };
}

/** Where a client hook lands — mirrors backend `ClientHookKind`. */
export type ClientHookKind = 'config' | 'launcher' | 'service-env' | 'proxy-config';

/** What an installed-version probe learned (backend `ClientVersionState`). */
export type ClientVersionState = 'ok' | 'missing' | 'unknown';

/** Newest published version of a client (backend `ClientUpdateInfo`). */
export interface ClientUpdateInfo {
  latest: string | null;
  available: boolean;
  url: string;
  checkedAt?: string;
  checking: boolean;
  error?: string;
}

/** One row of `/api/admin/gateway-models` — every gateway-addressable model id. */
export interface GatewayModelRow {
  id: string;
  owned_by: string;
  /** Human label from the provider def (ADR-0010 single def truth). May be
   *  the id-derived fallback the def writer stamps — pickers must not assume
   *  it is distinct from `id` (see `lib/model-options.ts` `modelOptionLabel`). */
  name?: string;
  tiers?: string[];
  kind?: string;
  members?: number;
  efforts?: string[];
  wire?: string;
  /** OCR catalog naming/alias hint for combo auto-create. `family` is the
   *  merge key; models sharing it become one combo. Display metadata only. */
  comboHint?: { id: string; label: string; family: string; match: 'canonical' | 'id' | 'name' };
}

/** One candidate the judge walks, in attempt order — the chain a decider name
 *  expands to (`providers/decider-candidates.ts`), so a combo or a tier alias
 *  never reads as a single blind choice. `available` is the health read that
 *  ORDERS the chain: an unavailable candidate is tried last, never dropped. */
export interface DeciderCandidate {
  id: string;
  available: boolean;
}

/** `GET /api/admin/decider/resolve` — who a decider name actually answers with. */
export interface DeciderResolution {
  model: string;
  /** Head of the chain: the model a single-shot console call uses. */
  resolved: string;
  candidates: DeciderCandidate[];
}

/** One client-owned model entry returned by a gateway plugin for mapping/picker UIs. */
export interface ClientModelOption {
  id: string;
  label?: string;
  /** A row the plugin ships ready-made (a preset), not an id reported by the client. */
  preset?: boolean;
  /** Suggested mapping target (an OCR ref) shipped with a preset row; prefilled when the row is added. */
  target?: string;
}

export interface ClientStatus {
  name: string;
  displayName: string;
  /** Metadata-only roster row: shown from the global runtime metadata table
   *  with no setup/teardown hook (backend `ClientHookStatus.metadataOnly`). */
  metadataOnly?: boolean;
  /** Hook summary or read-only reason (backend `ClientHookStatus.details`). */
  details?: string;
  /** Where the hook lands (backend `ClientAdapter.hookKind`). */
  hookKind: ClientHookKind;
  /** Package that PROVIDES this hook — absent for a hook the build ships.
   *  Stamped by the registry, so the console can point at the owning package
   *  (enable it, explain why it is missing) without a client→plugin table. */
  pluginId?: string;
  /** Package that owns this client's MODEL SURFACE (its `client-gateway`
   *  catalog). Declared by the hook itself; absent = no gateway-owned catalog. */
  catalogPlugin?: string;
  /** Passthrough launch verbs the hook publishes (`['cursor','cursor-agent']`)
   *  — the console renders `ocr <verb>` from here. */
  launch?: string[];
  /** Retired spellings of the verbs above — refused by the CLI, so never
   *  rendered as a start command (backend `ClientHookStatus.launchAliases`). */
  launchAliases?: string[];
  /** Brand asset key for this row's logo; absent = the client id is the asset
   *  name. Declared by the hook, so no client→logo table lives here. */
  icon?: string;
  /** Browser-extension clients: the browser-assigned extension id discovered
   *  from the local profile (unpacked ids differ per machine/path). Absent =
   *  not detected or not a browser extension. */
  extensionId?: string;
  /** Bare product name where the surface implies the variant; absent =
   *  `displayName`. */
  shortName?: string;
  configPath: string;
  exists: boolean;
  hooked: boolean;
  backupExists: boolean;
  /** Extra concrete models exposed in the client's model switcher (opencode) */
  extraModels?: string[];
  /** Installed CLI version vs the adapter's minimum-compatible floor (absent =
   *  the adapter declares no probe). `state` says what the probe learned:
   *  `missing` is the ONLY one a console may render as "not installed". */
  version?: { current: string | null; state: ClientVersionState; min?: string; meetsMin: boolean };
  /** Newest published version from the source this hook declares; display-only.
   *  Absent = the hook declares no verifiable release channel. */
  update?: ClientUpdateInfo;
  /** This client's model slots; value undefined = auto (intelligent routing). */
  modelSlots: { key: string; value?: string; default?: string; description?: string; label?: string }[];
  /** A file an adapter owns besides its primary `configPath` (Cursor's CLI
   *  launcher); `exists` probed at status time. Mirrors backend ClientArtifact. */
  artifacts?: ClientArtifact[];

  /** Family adapters (JetBrains): every supported product, present ones first;
   *  absent ones carry `available: false` and render disabled. Absent list =
   *  single-product adapter. Mirrors backend ClientProductStatus. */
  products?: ClientProductStatus[];

  /** Last inference traffic fingerprinted to this client's UA (ms epoch,
   *  backend in-memory activity ledger). Absent = none observed this boot.
   *  Display-only sort key for the dynamic roster order. */
  lastActiveAt?: number;
  /** Last successful hook (setup) of this client, ms epoch; the sort fallback
   *  before any traffic. Absent = not hooked this boot. */
  lastSetupAt?: number;

  /** Follow-catalog auto-resync is waiting (client was running on last attempt). */
  followCatalogPending?: boolean;
  /** Open follow-catalog issue for this card (pending or failed). */
  followCatalogIssue?: { status: 'pending' | 'failed'; reason: string };
}

export interface FollowCatalogIssue {
  id: string;
  kind: 'client' | 'gateway';
  status: 'pending' | 'failed';
  reason: string;
  apiKeyId?: string;
  at: number;
}

/** Mirrors backend FollowCatalogSyncError (one target's failure in a pass). */
export interface FollowCatalogSyncError {
  target: string;
  reason: string;
}

/** Mirrors backend FollowCatalogSyncRun (the outcome of one sync pass). */
export interface FollowCatalogSyncRun {
  at: number;
  reason: 'key' | 'pool';
  keyId?: string;
  synced: number;
  skipped: number;
  failed: number;
  errors: FollowCatalogSyncError[];
}

export interface FollowCatalogSyncState {
  enabled: boolean;
  pending: string[];
  failed: string[];
  issues: FollowCatalogIssue[];
  lastRun?: FollowCatalogSyncRun;
}

/** Mirrors backend ClientArtifact (a file an adapter owns besides `configPath`). */
export interface ClientArtifact {
  path: string;
  exists: boolean;
}

/** One product instance inside a family adapter (mirrors backend ClientProductStatus). */
export interface ClientProductStatus {
  /** Stable product key — also the `product` action target (`intellij-idea`, `goland`, …). */
  id: string;
  displayName: string;
  /** Brand asset key for the row's logo; absent = the id is the asset name. */
  icon?: string;
  /** Supported but not present on this machine: listed disabled, never acted on.
   *  Absent = available. */
  available?: boolean;
  version: string | null;
  configPath: string;
  exists: boolean;
  hooked: boolean;
  backupExists: boolean;
  /** Is the MITM root trusted where THIS product's JBR reads it (own store or
   *  the vmoptions copy)? `unknown` when the probe cannot run. */
  caTrusted: boolean | 'unknown';
  /** The ACP agent this hook provisioned (name = the agent's own identity). */
  agent: { name: string; version: string } | null;
  /** Files this product owns (settings, per-product agents dir) — the
   *  `.ocr-backup` snapshot is reversible state, never an artifact. */
  artifacts: ClientArtifact[];
}

/** Advise-only finding from a SUCCESSFUL client setup (backend
 *  `ClientActionWarning`): the artifact was written, but the client will still
 *  fail at use time until this is fixed. */
export interface ClientActionWarning {
  /** A core code (localized by the console), or a code the owning package
   *  declared in its manifest's `warningLabels`. */
  code: string;
  params?: Record<string, string>;
}

/** Mirrors backend OpenCodeAgentView (agent inventory for model binding). */
export interface OpenCodeAgentView {
  name: string;
  mode: 'primary' | 'subagent' | 'all';
  /** 'service' = live opencode v2 service roster (preferred); others = file-scan fallback. */
  source: 'builtin' | 'file' | 'config' | 'service';
  model?: string;
  /** Inherit target (config default model) — present only when `model` is
   *  absent; display-only, feeds the row's current-model infotip. */
  effective?: string;
  /** The agent's own description (frontmatter / config node / live roster) —
   *  the smart-assign decider's role context. Absent = unknown. */
  description?: string;
}

/** Mirrors backend ClientProfileMemoryEntry — per-client console form memory
 *  (config.yaml `clientProfileMemory`): a write-through mirror of the form's
 *  selections (saved on every pick). UI-only: never consulted by routing or
 *  by the hook itself. */
export interface ClientProfileMemoryEntry {
  /** models = slot → model-ref draft (pi/omp main, plain slot clients);
   *  agentModels = role/agent → raw draft ref (native pins included);
   *  extraModels = the custom model-list draft. Mirrors backend. */
  models?: Record<string, string>;
  agentModels?: Record<string, string>;
  extraModels?: string[];
  /** Custom virtual-tier draft (auto/lite/plus/pro/ultra); undefined =
   *  untouched — setup omits `virtualModels` (adapter default block); an
   *  array (possibly empty) scopes the block to that set. Mirrors backend. */
  virtualModels?: string[];
  /** Model-list source: 'default' = the console's "Default" tab (no concrete
   *  models exposed, the adapter's own virtual-entry block applies),
   *  'follow' = mirror the selected API key's effective model access,
   *  'custom' = manual picker. Mirrors backend. */
  modelMode?: 'default' | 'custom' | 'follow';
  /** Last-written gateway key id (apiKeys[].id); a stale id (deleted key)
   *  seeds nothing. Mirrors backend. */
  apiKeyId?: string;
  /** Context window (tokens) the last setup applied (see backend
   *  ClientProfileMemoryEntry) — re-applied on resync/re-takeover. */
  contextWindow?: number;
  /** Agent/role link table visibility (opencode, pi). OFF = table hidden and
   *  setup omits the agent payload entirely. Absent = seed from whether
   *  links exist. Mirrors backend. */
  linksOn?: boolean;
}

// Mirrors backend CircuitBreakerSnapshot (backend/src/resilience/types.ts)
export interface BreakerInfo {
  modelId: string;
  provider: string;
  tier?: string;
  state: 'CLOSED' | 'OPEN' | 'HALF_OPEN';
  /** Blast radius of the last trip delivered to this breaker: 'model_credential' | 'provider_credential' | 'model' | 'provider'. */
  scope?: 'model_credential' | 'provider_credential' | 'model' | 'provider';
  reason?: string;
  /** Machine-readable trip reason (backend BreakerReasonCode): trigger code on
   *  wrapped/manual trips, cause code on a hard trip. Absent = pre-code trip. */
  reasonCode?: string;
  reasonParams?: ReasonParams;
  category?: string;
  consecutiveFailures: number;
  totalRequests: number;
  totalSuccesses: number;
  totalFailures: number;
  lastFailureTime?: number;
  lastSuccessTime?: number;
  trippedAt?: number;
  cooldownUntil?: number;
  remainingCooldownMs: number;
  currentCooldownMs: number;
  halfOpenProbes: number;
  /** HALF_OPEN trial batch (spec rule #10): successes counted this episode. */
  halfOpenSuccesses: number;
  /** When this HALF_OPEN episode began (0 = not in one); recovery.halfOpen.maxWaitMs expires from here. */
  halfOpenEnteredAt?: number;
  /**
   * Present on model-credential breakers (model × credential). Model
   * rows never carry it — readers split the two layers on `undefined`.
   */
  keyHashPrefix?: string;
}

/* ─── circuitBreaker.rules — mirrors backend/src/resilience/types.ts 1:1 by
 * contract name (spec docs/design/circuit-breaker-rules-config.md, re-exported
 * via backend/src/config/types.ts). Every per-rule param is optional: an
 * ABSENT numeric key means "auto" (inherit the global knob); booleans/enums
 * are materialized by the backend sanitizer on config load. */

/** Blast-radius override for one trip rule ('auto' = keep the diagnosed scope). */
export type BreakerScopeOverride = 'auto' | 'model_credential' | 'provider_credential' | 'model' | 'provider';

/** HALF_OPEN re-trip policy (spec rule #9). */
export type OnCanaryFailureMode = 'backoff' | 'initial' | 'close';

/** A counted error class: whether it is recorded at all, and the floor its trips inherit. */
export interface BreakerCountingClassRule {
  enabled?: boolean;
  minCooldownMs?: number;
}

export interface BreakerCountingConfig {
  serverErrors?: BreakerCountingClassRule;
  unknownErrors?: BreakerCountingClassRule;
  /** Countedness of a throttle (HTTP 429) has NO toggle; this owns only the no-Retry-After floor. */
  rateLimitErrors?: { minCooldownMs?: number };
  /** Request-fault 4xx (by status, not wording): default OFF = non-penalizing CLIENT_ERROR. No cooldown param — the tripping rule's ladder applies. */
  clientErrors?: { enabled?: boolean };
}

export interface BreakerQuotaTripRule {
  enabled?: boolean;
  cooldownMs?: number; // default: quotaCooldownMs
  scope?: BreakerScopeOverride;
}

export interface BreakerAuthTripRule {
  enabled?: boolean;
  cooldownMs?: number; // default: quotaCooldownMs
  markSuspect?: boolean; // default true; false stops NEW SUSPECT flags only
  scope?: BreakerScopeOverride;
}

export interface BreakerRateLimitEscalationRule {
  enabled?: boolean; // OFF = a plain 429 stays model_credential-scoped forever
  distinctModels?: number; // distinct models of ONE credential throttled inside the window; default 3
  windowMs?: number; // observation window for the distinct-model count; default 120000
  cooldownMs?: number; // escalated provider-credential cooldown; default 60000, clamped to [1s, maxCooldownMs]
}

export interface BreakerRateLimitTripRule {
  enabled?: boolean; // OFF = a long-Retry-After throttle downgrades to a counted statistical failure (NOT ignored)
  hardTripAboveMs?: number; // hard/counted boundary; default: retry.inplace.maxRateLimitWaitMs
  minCooldownMs?: number; // floor of the Retry-After-derived cooldown; default today's hardcoded 1000
  scope?: BreakerScopeOverride;
  escalate?: BreakerRateLimitEscalationRule;
}

export interface BreakerConsecutiveFailuresTripRule {
  enabled?: boolean;
  threshold?: number; // default: failureThreshold
  initialCooldownMs?: number; // default: initialCooldownMs
  cooldownMultiplier?: number; // default: cooldownMultiplier
  maxCooldownMs?: number; // default: maxCooldownMs
  scope?: BreakerScopeOverride;
}

export interface BreakerFailureRateTripRule {
  enabled?: boolean;
  windowSize?: number; // sizes the shared outcome ring buffer; default: slidingWindowSize
  failureRate?: number; // ratio 0..1; default: failureRateThreshold
  minCalls?: number; // rate evaluated only with >= this many recorded calls; default: windowSize, clamp <= windowSize
  cooldownMs?: number; // default: initialCooldownMs
  scope?: BreakerScopeOverride;
}

export interface BreakerTripConfig {
  quota?: BreakerQuotaTripRule;
  auth?: BreakerAuthTripRule;
  rateLimit?: BreakerRateLimitTripRule;
  consecutiveFailures?: BreakerConsecutiveFailuresTripRule;
  failureRate?: BreakerFailureRateTripRule;
}

export interface BreakerHalfOpenRecoveryConfig {
  maxProbes?: number; // trial budget AND the active-prober per-cycle budget; default: halfOpenMaxProbes, clamp >= 1
  successThreshold?: number; // successes required to CLOSE; default 1, clamp <= maxProbes
  maxWaitMs?: number; // cap on lingering in HALF_OPEN; default 0 = wait forever
}

export interface BreakerRecoveryConfig {
  onCanaryFailure?: OnCanaryFailureMode; // 'close' never applies to MANUAL breakers
  cooldownMultiplier?: number; // ladder factor for 'backoff'; default: cooldownMultiplier
  halfOpen?: BreakerHalfOpenRecoveryConfig;
}

export interface BreakerProviderRulesConfig {
  counting?: BreakerCountingConfig;
  trip?: BreakerTripConfig;
  recovery?: BreakerRecoveryConfig;
}

export interface BreakerRulesConfig extends BreakerProviderRulesConfig {
  /** Sparse per-provider overrides; absent fields fall back to global rules/knobs. */
  byProvider?: Record<string, BreakerProviderRulesConfig>;
}

/** Fully-resolved effective ruleset (resolved at startup + on every hot-apply, spec invariant 5): every parameter carries a concrete value. */
export interface ResolvedBreakerRules {
  shadow: boolean;
  counting: {
    serverErrors: { enabled: boolean; minCooldownMs: number };
    unknownErrors: { enabled: boolean; minCooldownMs: number };
    rateLimitErrors: { minCooldownMs: number };
    clientErrors: { enabled: boolean };
  };
  trip: {
    quota: { enabled: boolean; cooldownMs: number; scope: BreakerScopeOverride };
    auth: { enabled: boolean; cooldownMs: number; markSuspect: boolean; scope: BreakerScopeOverride };
    rateLimit: {
      enabled: boolean;
      hardTripAboveMs: number;
      minCooldownMs: number;
      scope: BreakerScopeOverride;
      escalate: { enabled: boolean; distinctModels: number; windowMs: number; cooldownMs: number };
    };
    consecutiveFailures: {
      enabled: boolean;
      threshold: number;
      initialCooldownMs: number;
      cooldownMultiplier: number;
      maxCooldownMs: number;
      scope: BreakerScopeOverride;
    };
    failureRate: {
      enabled: boolean;
      windowSize: number;
      failureRate: number;
      minCalls: number;
      cooldownMs: number;
      scope: BreakerScopeOverride;
    };
  };
  recovery: {
    onCanaryFailure: OnCanaryFailureMode;
    cooldownMultiplier: number;
    halfOpen: { maxProbes: number; successThreshold: number; maxWaitMs: number };
  };
}

/** Banner state of automatic tripping (five-switch predicate, spec "Zero-rule state"). */
export type AutomaticTrippingStatus = 'on' | 'partly_off' | 'all_off';

/** Guardrails-snapshot view of the effective ruleset for the UI banner. */
export interface BreakerRulesStatus {
  automatic: AutomaticTrippingStatus;
  shadow: boolean;
  rules: ResolvedBreakerRules;
  /** Effective rulesets for providers carrying a `rules.byProvider` entry. */
  byProvider?: Record<string, ResolvedBreakerRules>;
}

/** The classifier's intrinsic, PRE-OVERRIDE disposition for a class (backend
 *  ClassifierDisposition). Advisory only: the operator's rule switches in block A
 *  decide the effective disposition, so the console never prints this as truth —
 *  it only seeds the reference row's "not counted by default" emphasis. */
export type ClassifierDisposition = 'hard_trip' | 'counted' | 'ignored';

/**
 * Read-only reference descriptor of the classifier's FIXED mapping (backend
 * ClassifierTaxonomyEntry). Single-sourced from the gateway's CLASSIFIER_TAXONOMY
 * and pinned to classify() by a backend test — the console renders it, never
 * re-declares the behavior. `category` reuses the FailureErrorClass vocabulary
 * (the auto-detected subset); `defaultScope`/variants reuse BreakerTripScope.
 */
export interface ClassifierTaxonomyEntry {
  category: Exclude<FailureErrorClass, 'MANUAL' | 'TIMEOUT'>;
  defaultScope: BreakerTripScope;
  disposition: ClassifierDisposition;
  countingToggle: boolean;
  governedBy: string;
  hostScope?: BreakerTripScope;
  providerCredentialScope?: BreakerTripScope;
  conditionalHardTrip?: boolean;
  marksSuspect?: boolean;
  /** HTTP statuses classified UNKNOWN with model scope (404/410). */
  modelScopeStatuses?: number[];
}

export interface CircuitBreakerPersistenceConfig {
  debounceMs?: number; // breaker-state file flush debounce; default 1000
}

/** Full circuitBreaker config mirror (backend CircuitBreakerConfig) — the saved-config draft shape on /breaker-rules. */
export interface CircuitBreakerConfig {
  enabled?: boolean;
  failureThreshold?: number;
  slidingWindowSize?: number;
  failureRateThreshold?: number;
  initialCooldownMs?: number;
  maxCooldownMs?: number;
  cooldownMultiplier?: number;
  quotaCooldownMs?: number;
  halfOpenMaxProbes?: number;
  activeProbing?: {
    enabled?: boolean;
    intervalMs?: number;
  };
  credentialAffinity?: {
    cacheTtlMs?: number;
  };
  /** Per-rule toggles/params; absent = today's behavior byte-for-byte. */
  rules?: BreakerRulesConfig;
  /** Shadow mode: rules evaluate and record fully, the gate verdict never denies. */
  shadow?: boolean;
  /** Breaker-memory flush policy. */
  persistence?: CircuitBreakerPersistenceConfig;
}

/**
 * Manual trip/reset granularity — mirrors backend TripScope.
 * 'model' is the default whole-model breaker; 'model_credential' is one (model, credential)
 * tuple; 'provider_credential' is one provider credential across its provider's models;
 * 'provider' is every tuple of every model of the provider (host-level takedown).
 */
export type BreakerTripScope = 'model' | 'model_credential' | 'provider_credential' | 'provider';

export interface BreakerScopeResponse {
  status: string;
  scope?: BreakerTripScope;
  /** Breakers taken down (trip) / reset (reset). */
  affected?: number;
  resetCount?: number;
  message?: string;
}

/** Which of the two loopback listeners a start failure is about (backend ingress-proxy/status.ts). */
export type IngressListenerId = 'http' | 'socks5';

/** The facts behind a classified start failure — enough for the console to name the fix. */
export interface IngressStartErrorDetail {
  listener: IngressListenerId;
  host: string;
  port: number;
  holderPid?: number;
  holderName?: string;
  /** The runtime's errno code of a refused bind (`bind_refused`). */
  cause?: string;
  /** The sibling that DID bind in the same start and was closed with the failure. */
  closedListener?: IngressListenerId;
  closedPort?: number;
}

/** Inbound ingress-proxy runtime status — mirrors backend `IngressProxyRuntimeStatus` (ingress-proxy/status.ts). */
export interface IngressProxyRuntimeStatus {
  /** The saved switch (both admin payloads always set it). */
  enabled: boolean;
  /** ADR-0019: upstream certificate verification is OFF — a standing risk. */
  upstreamInsecure?: boolean;
  running: boolean;
  port?: number;
  /** Loopback SOCKS5 inlet port. */
  socksPort?: number;
  host?: string;
  startedAt?: number;
  /** Human-readable failure line (English); the localized fallback. */
  error?: string;
  /** Machine class of `error`; known classes render localized. */
  errorCode?: 'port_in_use' | 'bind_refused' | 'start_failed';
  errorDetail?: IngressStartErrorDetail;
  /** Start attempts since the listener was last running in this process. */
  attempts?: number;
  /** Epoch ms of the next scheduled retry; absent when nothing is scheduled. */
  nextRetryAt?: number;
}

/** POST /api/admin/proxy/ingress/restart — result-object answer; a refusal (ports taken) is a normal answer, not an HTTP error. */
export interface IngressRestartResult {
  ok: boolean;
  status: 'ok' | 'error';
  /** Live status after a successful apply. */
  ingressProxy?: IngressProxyRuntimeStatus;
  /** Machine reason for a refusal (`ingress-port-in-use` | `ingress-bind-refused` | `ingress-start-failed`). */
  code?: string;
  message?: string;
  detail?: IngressStartErrorDetail;
}

// Masked provider entry from /api/admin/status (ProviderConfig with apiKey masked)
// Mirrors backend /api/admin/status payload exactly (backend/src/routes/console.ts handleStatus)
export interface GatewayStatusResponse {
  status: string;
  /** Runtime gateway version (backend/src/version.ts). Optional: older gateways omit it. */
  version?: string;
  timestamp: string;
  /** Actual gateway listening port (config.yaml `port`). */
  port: number;
  /**
   * Book-set this process booted with (backend console.ts handleStatus).
   * Optional: older gateways omit the field entirely.
   */
  env?: { name: string; configPath: string };
  metrics: GatewayMetrics;
  circuitBreakers: {
    total: number;
    healthy: number;
    tripped: number;
    halfOpen: number;
    breakers: BreakerInfo[];
    /**
     * Model × credential breaker summary.
     * Additive: older gateways omit it; the model counts above never include
     * model-credential breakers.
     */
    modelCredentials?: {
      total: number;
      healthy: number;
      tripped: number;
      halfOpen: number;
      breakers: BreakerInfo[];
    };
    /**
     * EFFECTIVE (startup-resolved) ruleset + five-switch banner state (breaker
     * rules spec; backend console.ts handleStatus). Additive: older gateways
     * omit it — the UI then derives live values from the saved config.
     */
    rules?: BreakerRulesStatus;
    /**
     * Static read-only reference: the classifier's fixed error-class mapping
     * (backend CLASSIFIER_TAXONOMY, ADR-0004 §1). Additive: older gateways omit
     * it and the breaker-rules classifier-reference panel stays hidden.
     */
    classifier?: ClassifierTaxonomyEntry[];
  };
  /**
   * Runtime credential directory (provider + keyHash prefix only). Additive:
   * older gateways omit it. Lets the guardrails matrix name an orphan breaker
   * as the inline config-baked default credential instead of a bare #hash.
   */
  credentialHashes?: { provider: string; keyHashPrefix: string }[];
  /** Inbound ingress-proxy runtime status (backend ingress-proxy/status.ts). */
  ingressProxy?: IngressProxyRuntimeStatus;
  /** Lightweight TUN capture summary (pure in-memory/cached reads, zero OS
   *  subprocesses) for the console-wide restart notice on the 3 s status poll.
   *  Additive: older gateways omit it. */
  globalProxy?: {
    tun?: {
      selected: boolean;
      active: boolean;
      restoring: boolean;
    };
  };
}

/** GET /api/admin/clients — roster only (backend console.ts §3'). */
export interface ClientRosterResponse {
  status: string;
  clients: ClientStatus[];
}


/** One row of the ingress-proxy access log (backend ingress-proxy/access-log.ts). */
export interface ProxyAccessEvent {
  id: string;
  ts: number;
  kind: 'connect' | 'http';
  host: string;
  port: number;
  method?: string;
  path?: string;
  status?: number;
  durationMs?: number;
  reqBytes: number;
  respBytes: number;
  requestHeaders?: Record<string, string>;
  responseHeaders?: Record<string, string>;
  requestBody?: string;
  responseBody?: string;
  /** 'hex' when THAT side's stored body is an INLINE hex dump (persist off). */
  reqBodyFormat?: 'hex';
  resBodyFormat?: 'hex';
  /** bodies-dir ref (`<day>/<name>.bin`) when THAT binary body was persisted as a raw file. */
  reqBodyFile?: string;
  resBodyFile?: string;
  /** Opaque download token for the persisted body — the console's ONLY way to
   *  address it (one neutral URL, no storage/subsystem detail). */
  reqBodyToken?: string;
  resBodyToken?: string;
  /** Sniffed MIME for the persisted binary body file. */
  reqBodyMime?: string;
  resBodyMime?: string;
  truncated?: boolean;
  /** Wire protocol of the serving transport ('h1' | 'h2' | 'ws') — console protocol column. */
  wire?: string;
  note?: string;
}

/** One row of the federated traffic timeline — a discriminated union on
 *  `source`: the proxy access log, or a plugin gateway's traffic feed. */
export type TimelineRow =
  | { source: 'proxy'; ev: ProxyAccessEvent }
  | { source: string; ex: PluginTrafficEvent };

export interface ProxyTimelineResponse {
  status: string;
  /** Live scope only: whether the proxy access log is recording. */
  enabled?: boolean;
  /** Live scope only: per-side inline capture cap; absent = the backend
   *  default cap (`DEFAULT_PROXY_ACCESS_LOG_BODY_BYTES`, 1 MiB), 0 = headers. */
  bodyBytes?: number;
  /** Federated rows, newest first (both scopes — the backend merges). */
  rows: TimelineRow[];
  /** Exact count across ALL sources. Live: the merged tail's length (the
   *  console pages it locally). History: the paged query's exact total. */
  total: number;
  /** History scope: the served page / page count. */
  page?: number;
  pages?: number;
}

/** One host row of the ingress-proxy host summary (backend
 *  ingress-proxy/host-stats.ts). */
export interface ProxyHostStat {
  host: string;
  requests: number;
  httpRequests: number;
  connectRequests: number;
  pluginRequests: number;
  errors: number;
  reqBytes: number;
  respBytes: number;
  firstSeen: number;
  lastSeen: number;
}

export interface ProxyHostsResponse {
  status: string;
  hosts: ProxyHostStat[];
  totalHosts: number;
  enabled?: boolean;
  persist?: boolean;
  retentionDays?: number;
}

/** The ONE history-delete task (single-flight, no job id): the gateway runs
 *  at most one persisted rewrite at a time in a worker thread and reports it
 *  through this record. `filesDone/filesTotal` drive the progress label;
 *  `deleted` is the per-source count the completion toast shows. */
export interface ProxyHistoryDeleteTask {
  state: 'idle' | 'running' | 'done' | 'failed';
  startedAt?: number;
  finishedAt?: number;
  filesDone: number;
  filesTotal: number;
  deleted: { proxy: number; plugins: Record<string, number> };
  error?: string;
}

/** One RAW captured exchange in a client-gateway plugin's generic traffic
 *  feed (base64 bodies stripped by the route; decoded layers attached). */
export interface PluginTrafficEvent {
  /** Persisted row identity (feeds written after ids existed) — the delete key. */
  id?: string;
  ts?: string;
  authority?: string;
  method?: string;
  path?: string;
  reqContentType?: string;
  resContentType?: string;
  status?: number;
  durationMs?: number;
  /** Wire the plugin relayed this exchange over (its own vocabulary, e.g.
   *  `h1-splice` / `h2`). */
  via?: string;
  reqTruncated?: boolean;
  resTruncated?: boolean;
  /** Captured header maps (names lowercased, values capped by the plugin). */
  reqHeaders?: Record<string, string>;
  resHeaders?: Record<string, string>;
  /** Small hex preview of each captured side (≤1KiB) — the no-decoder fallback. */
  reqHex?: string;
  resHex?: string;
  /** Sidecar refs of the FULL captured bodies (`<day>/<id>-<side>.bin`). */
  reqBodyFile?: string;
  resBodyFile?: string;
  /** Opaque download token for the persisted body (neutral URL, see above). */
  reqBodyToken?: string;
  resBodyToken?: string;
  /** Full captured byte counts (independent of the display window). */
  reqBodyBytes?: number;
  resBodyBytes?: number;
  decoded?: { decoder: string; layers: { name: string; side?: 'req' | 'res'; frames?: unknown[] }[] };
}

export interface PluginTrafficDecodersResponse {
  status: string;
  decoders: { id: string; label: string }[];
}

export interface PluginTrafficResponse {
  status: string;
  days: number;
  truncated?: boolean;
  events: PluginTrafficEvent[];
}

/** Capture mechanisms Global Proxy can offer (backend ingress-proxy/global-proxy.ts). */
export type GlobalProxyMode = 'system-proxy' | 'tun';

/** Why TUN capture cannot run on this machine (backend ingress-proxy/global-tun.ts). */
export type GlobalProxyTunUnavailableReason =
  | 'platform-unsupported'
  | 'binary-missing'
  | 'privilege-required'
  | 'driver-missing';

/** How the core gets the privilege TUN needs: the gateway already has it, or
 *  enabling TUN asks for it (one consent dialog, the gateway stays unprivileged). */
export type GlobalProxyTunElevation = 'granted' | 'prompt' | 'none';

export interface GlobalProxyTunInfo {
  /** True when this machine can activate TUN capture now. */
  available: boolean;
  reason?: GlobalProxyTunUnavailableReason;
  elevation: GlobalProxyTunElevation;
  /** True when the core is reachable and reports `tun.enable: true`. */
  active: boolean;
  /** True when a persisted ownership marker exists (active or stale). */
  configured: boolean;
  /** True when the operator's chosen capture mode is TUN — also after a
   *  restart that could not restore capture (older gateways omit it). */
  selected?: boolean;
  /** True while an automatic restore (boot resume / watchdog heal) is in
   *  flight — it may be waiting on the OS consent dialog, so
   *  `selected && !active` is not yet a finished failure. */
  restoring?: boolean;
  ingressPort?: number;
  directPort?: number;
}

/** Machine-wide Global Proxy state (backend ingress-proxy/global-proxy.ts). */
export interface GlobalProxyStatus {
  platform: string;
  supported: boolean;
  /** Mode currently owning the machine-wide capture, if any. */
  mode: GlobalProxyMode;
  /** Modes this machine can activate (`tun` when TUN capture is available). */
  availableModes?: GlobalProxyMode[];
  state: 'off' | 'on' | 'external' | 'stale' | 'unsupported' | 'unreadable';
  /** Pre-OCR OS record while OCR owns (or owned) the capture; present even
   *  when the live OS read fails, so Clear stays reachable. */
  snapshot?: { platform?: string; setAt?: number; targetServer?: string };
  currentServer?: string;
  /** Sanitized OS read failure when the proxy state could not be inspected. */
  readError?: string;
  targetServer?: string;
  /** Loopback SOCKS5 listener written into the OS settings alongside HTTP(S). */
  socksServer?: string;
  override?: string;
  caPath: string;
  proxyEnabled?: boolean;
  /** Raw TCP/UDP forwarding switches (ingressProxy.forward). */
  forward?: { tcp: 'rules' | 'proxy' | 'direct'; udp: 'reject' | 'proxy' | 'direct' };
  /** Ingress listeners live status (backend console.ts globalProxyPayload). */
  ingress?: IngressProxyRuntimeStatus;
  /** TUN capture layer status; older gateways omit the field. */
  tun?: GlobalProxyTunInfo;
  /** PAC URL on the gateway's own origin (request Host + gateway port), never
   *  the console document's origin. Optional: older gateways omit it. The
   *  script points at the ingress proxy port, never at the sealed mixed port. */
  pacUrl?: string;
}

/** Outcome of the machine-wide proxy cleanup (backend global-proxy.ts). */
export interface MachineProxyCleanupResult {
  cleared: string[];
  skipped: string[];
  failed: string[];
  /** How the privileged part got its privilege: nothing needed it, the
   *  operator consented, declined the dialog, or the session cannot ask. */
  elevation: 'none' | 'granted' | 'declined' | 'unavailable';
  /** Commands to run by hand to finish what is left over (present only
   *  when something remains; empty on a clean machine). */
  manual: string[];
}

/** Global Proxy exit response: `cleanup` is present only when `deep` was requested. */
export type GlobalProxyExitResult = GlobalProxyStatus & { cleanup?: MachineProxyCleanupResult };

/** One TUN-kind adapter on this machine (backend ingress-proxy/global-tun.ts). */
export interface TunAdapter {
  device: string;
  /** The adapter description where the platform has one (Windows). */
  description?: string;
  /** Windows and Linux only; macOS does not say whether a utun is in use. */
  status?: 'connected' | 'disconnected';
  /** The OS routes general Internet traffic through it: the one sign that it
   *  is capturing the machine. An adapter merely existing is no conflict. */
  defaultRoute: boolean;
  /** The default route belongs to OCR's own running TUN capture. */
  own?: boolean;
  /** Windows only: a disconnected Wintun adapter an earlier client left behind,
   *  which the console may uninstall on request. TAP-Windows adapters are never
   *  offered, and neither is anything connected or carrying traffic. */
  removable?: boolean;
}

/** On-demand TUN adapter diagnostic (backend `listTunAdapters`). */
export interface TunAdapterList {
  /** False where the platform has no adapter listing. */
  supported: boolean;
  adapters: TunAdapter[];
}

/** Outcome of uninstalling the ticked leftover Wintun adapters (backend
 *  `removeDisconnectedWintunAdapters`), read back from a fresh listing. */
export interface TunAdapterRemovalResult {
  /** Interface names that are gone. */
  removed: string[];
  /** Candidates still present afterwards. */
  failed: string[];
  /** Ticked names that were not candidates at the moment of the call —
   *  connected, carrying traffic or already gone. Never attempted. */
  skipped: string[];
}

/** Why a URL would (or would not) be captured by Global Proxy
 *  (backend ingress-proxy/path-probe.ts). */
export type PathProbeCaptureReason =
  | 'loopback'
  | 'tun'
  | 'system-proxy'
  | 'system-proxy-bypass'
  | 'inactive'
  | 'stale'
  | 'external'
  | 'unsupported';

/** Which ingress listener receives the connection under active capture. */
export type PathProbeEntry = 'http-ingress' | 'socks-inlet';

export interface PathProbeCapture {
  mode: GlobalProxyMode;
  state: GlobalProxyStatus['state'];
  applies: boolean;
  reason: PathProbeCaptureReason;
  entry: PathProbeEntry;
  ingress: { port: number; socksPort: number; enabled: boolean; running: boolean };
  forward: { tcp: 'rules' | 'proxy' | 'direct'; udp: 'reject' | 'proxy' | 'direct' };
}

/** DNS step: honest about who resolves the hostname under the active mode. */
export type PathProbeDns =
  | {
      state: 'core';
      rcode: number;
      answers: Array<{ name: string; type: string; ttl: number; data: string }>;
    }
  | { state: 'local'; addresses: string[] }
  | { state: 'core-error'; code: 'not-running' | 'dns-timeout' | 'dns-disabled' | 'dns-failed' };

export interface MatchedHostEgressRule {
  pattern: string;
  egress: 'direct' | 'proxy';
  target?: string;
}

/** Egress step: the same decision a live dial makes for this host. */
export type PathProbeEgress =
  | { via: 'proxy'; proxy: string; proxyMode: 'mihomo' | 'url'; hostRule?: MatchedHostEgressRule }
  | { via: 'direct'; tunBypass: boolean; hostRule?: MatchedHostEgressRule }
  | {
      via: 'blocked';
      reason: 'rejected' | 'no-endpoint' | 'tun-direct-unavailable' | 'tun-upstream-unavailable';
    };

/** POST /api/admin/proxy/path-probe response. */
export interface ProxyPathProbeResult {
  status: 'ok';
  url: string;
  scheme: 'http' | 'https';
  host: string;
  port: number;
  targetIps: string[];
  capture: PathProbeCapture;
  dns: PathProbeDns | null;
  ingress: HostDecision | null;
  egress: PathProbeEgress | null;
}

/**
 * Persisted MITM CA identity — mirrors the backend contract `CaMeta`
 * (ingress-proxy/ca.ts `describeCa`). Never key material.
 */
export interface CaMeta {
  /** Absolute path of the PEM clients must trust. */
  path: string;
  fingerprintSha256: string;
  subject: string;
  notBefore: string;
  notAfter: string;
}

/**
 * Platform trust state of the MITM CA — mirrors the backend
 * `GET /api/admin/proxy/ingress/ca/trust` answer. `unknown` means the probe could not
 * run (missing platform tool / permissions), NOT "not trusted".
 */
export interface CaTrustResponse {
  trusted: boolean | 'unknown';
  /** Absolute PEM path the probe inspected. */
  caPath: string;
  /** Epoch ms of the probe that produced this answer; ABSENT when no probe ran
   *  (there is no CA file to identify yet). */
  checkedAt?: number;
}

/**
 * Installed-root DETECTION — mirrors the backend contracts
 * `CaInventoryReport` / `CaInstalledRoot` / `CaInventoryStore`
 * (ingress-proxy/ca-inventory.ts).
 *
 * Detection, not monitoring: one read-only pass per request, no cached state.
 * `state: 'unknown'` means NO store could be read — render it as "could not
 * check", never as "nothing installed": an empty list is evidence only when
 * `state` is `'ok'`.
 *
 * `thumbprintSha1` is the delete identity every platform store uses. It is NOT
 * `CaMeta.fingerprintSha256` — different hash, different purpose.
 */
export type CaInventoryStoreId =
  | 'win-user-root'
  | 'win-machine-root'
  | 'darwin-login'
  | 'darwin-system'
  | 'darwin-system-roots'
  | 'linux-anchor'
  | 'linux-bundle'
  | 'linux-nss';

/** Why a row carries no removal command (i18n key suffix `caInvHint_<code>`). */
export type CaRemoveHint = 'elevation' | 'sourceAnchor' | 'nssNickname' | 'noIdentity' | 'unsupported';

/** Why a store produced no answer (i18n key suffix `caInvFail_<code>`). */
export type CaStoreFailure = 'toolMissing' | 'notReadable' | 'unparsed' | 'tooLarge';

/** One OCR root as found in ONE store (the same certificate can sit in several). */
export interface CaInstalledRoot {
  store: CaInventoryStoreId;
  /** Concrete location: a file path, an NSS db path or a keychain path. */
  location: string;
  /** SHA-1, lowercase hex, no separators — the delete identity. */
  thumbprintSha1: string;
  subject: string;
  commonName: string;
  notBefore?: string;
  notAfter?: string;
  /** True for the certificate this gateway signs with right now. */
  isActive: boolean;
  removeCommand?: string;
  removeHint?: CaRemoveHint;
}

/** One consulted store: `skipped` = absent on this host, `unreadable` = no answer. */
export interface CaInventoryStore {
  store: CaInventoryStoreId;
  location: string;
  status: 'ok' | 'skipped' | 'unreadable';
  reason?: CaStoreFailure;
  /** The platform tool's own error line — diagnostic detail, never a label. */
  detail?: string;
  /** Certificates this store contributed to `certs` (absent on non-`ok` rows). */
  matched?: number;
}

export interface CaInventoryResponse {
  state: 'ok' | 'unknown';
  platform: string;
  checkedAt: number;
  activeThumbprintSha1: string | null;
  activeSubject: string | null;
  certs: CaInstalledRoot[];
  stores: CaInventoryStore[];
  /** True when the row cap cut the list short. */
  truncated: boolean;
}

/**
 * Ingress-proxy rule table (backend ingress-proxy/rules.ts, ADR-0018 second
 * revision).
 *
 * ONE ordered table, first match wins. Each row carries TWO fields splitting
 * the decision into its axes: `ingress` — what happens at ingress (`intercept`
 * = MITM (a specific row means it; on the catch-all row it is only the default
 * posture for hosts nothing claims); `passthrough` = blind tunnel; `reject` =
 * 403 on admission) — and `egress` — where the bytes exit (`direct` /
 * `proxy` / `auto`). A `reject` row uses `egress: 'direct'`. Loopback is always
 * passthrough + direct; an unmatched host takes the catch-all's `egress` and is
 * blind-tunneled unless a live client-gateway plugin CLAIMS it or the audit
 * posture (`intercept: 'all'`) is on (ADR-0018 Revision 4).
 */
export type RuleIngress = 'intercept' | 'passthrough' | 'reject';

/**
 * The interception posture (ADR-0018 Revision 4) — `'claims'` (default) decrypts
 * only plugin-claimed hosts and explicit `ingress: intercept` rows; `'all'` is
 * the machine-wide audit posture. Parity-checked against the backend's
 * `INTERCEPT_POSTURES` by `ingress-proxy-console-vocabulary-parity.test.ts`.
 */
export type InterceptPosture = 'claims' | 'all';

/** Where the bytes exit. `auto`: through the outbound proxy when it is enabled
 *  with a valid endpoint, direct otherwise (ADR-0018 Revision 9). */
export type RuleEgress = 'direct' | 'proxy' | 'auto';

/** The exit half of a decision — where the bytes go. `auto` is the declared
 *  intent; a probe's resolved `egress` states what it currently dials. */
export type RuleExit = 'direct' | 'proxy' | 'auto' | 'reject';

/** One row of the rule table. `match` is a glob over the bare hostname. */
export interface IngressProxyRule {
  match: string;
  ingress: RuleIngress;
  egress: RuleEgress;
}

/** Lint codes — the console owns the wording (i18n); the backend owns the rule. */
export type RuleWarningCode =
  | 'invalid-rule'
  | 'unreachable-rule'
  | 'no-catch-all'
  | 'catch-all-intercepts'
  | 'proxy-rule-without-proxy'
  | 'claim-owns-egress'
  | 'claim-ingress-blinded'
  | 'claim-proxy-without-proxy';

export interface RuleWarning {
  code: RuleWarningCode;
  /** Index into the RAW rules array (the row the operator typed). */
  ruleIndex?: number;
  /** English detail for logs — never rendered untranslated. */
  detail?: string;
}

/** Which tier of a client-gateway claim owns the egress under its hosts (backend
 *  `ClaimEgressSource`): the operator's plugin-level switch, the plugin's own
 *  per-request code, or the manifest's declared default. */
export type ClaimEgressSource = 'operator' | 'code' | 'manifest';

/** The full decision for a probe host — the console preview + the ledger note. */
export interface HostDecision {
  action: RuleExit;
  tunnel: boolean;
  /** `claim` = a live client-gateway plugin claims this host, so it is decrypted. */
  reason: 'loopback' | 'rule' | 'claim' | 'fallback';
  /**
   * Set when a claiming gateway's own tier decided the EXIT: which tier spoke
   * (ADR-0018 Revision 5). The provenance the probe needs, because `reason` says why
   * the host is decrypted and nothing about who chose the egress under it.
   */
  egressClaim?: ClaimEgressSource;
  ruleIndex?: number;
  match?: string;
}

export interface RulesResolveResponse {
  status: string;
  rules: IngressProxyRule[];
  warnings: RuleWarning[];
  /** `config.proxy.enabled` — a `proxy` row is inert while this is false. */
  proxyEnabled: boolean;
  /** Interception posture in force (or the UNSAVED one when the body carried it). */
  intercept: InterceptPosture;
  /** Hosts a live client-gateway plugin claims — decrypted under `claims`. */
  claimed: string[];
  /** The same claim set, attributed: which plugin declares which hosts. */
  claimSources: ClaimSource[];
  /** Null when the request carried no probe host. */
  decision: HostDecision | null;
}

/** One live client-gateway plugin and the hosts it claims. */
export interface ClaimSource {
  pluginId: string;
  hosts: string[];
  /**
   * The egresses this plugin's claims currently ask for (ADR-0018 Revision 5) — normally
   * one entry, empty when nothing speaks (the table decides) and two when the
   * hosts differ, which the plugin's own per-host answer can do legitimately.
   * It is an egress name, never a proxy address.
   */
  egress: Array<'proxy' | 'direct'>;
  /**
   * The operator's plugin-level egress override (ADR-0018 Revision 8):
   * `inherit` lets the plugin's own code / manifest answer, `direct` / `proxy`
   * override every host this plugin claims. Absent when the package has no
   * core-injected egress switch, so the dialog draws no control for it.
   */
  operatorEgress?: 'inherit' | 'direct' | 'proxy';
  /**
   * The Clients-page rows (/clients/proxy) whose hook belongs to this gateway
   * package, with each one's live `hooked` state. A loaded gateway claims its
   * hosts whether or not its client is hooked up; the dialog uses this only to
   * mark the rows whose client is not attached yet. Empty when the package
   * ships no client adapter.
   */
  clients: ClaimSourceClient[];
  /**
   * Each claimed host resolved through the SAME backend resolver the proxy routes
   * call, so the dialog shows what the table plus the claim actually decide
   * today — not just what the manifest intends. `tunnel` is the field that
   * matters here: a `passthrough` row over a claimed host blinds the gateway
   * that claims it (the claim owns the connection, never the operator's right
   * to decrypt).
   */
  outcomes: ClaimHostOutcome[];
}

/** One client row on the Clients page whose hook belongs to a gateway package. */
export interface ClaimSourceClient {
  name: string;
  displayName: string;
  /** The /clients/proxy `hooked` flag — is this client actually routed through the gateway? */
  hooked: boolean;
}

/** One claimed host as the resolver sees it, right now, with the unsaved table. */
export interface ClaimHostOutcome {
  host: string;
  action: RuleExit;
  tunnel: boolean;
  /** Why the host is decrypted / tunneled. */
  reason: HostDecision['reason'];
  /** Which tier of the claim owns the exit; absent means the table does. */
  egressClaim?: ClaimEgressSource;
  /** Which raw table row decided, when `reason` is `rule`. */
  ruleIndex?: number;
}

/** `POST /api/admin/proxy/ingress/tighten` — the catch-all rewritten to a blind tunnel. */
export interface TightenRulesResponse {
  status: string;
  rules: IngressProxyRule[];
  intercept: InterceptPosture;
  warnings: RuleWarning[];
}

/**
 * Structured arguments for a localized routing reason — the optional
 * `reasonParams` the gateway emits beside `reason`. Values arrive ready to be
 * substituted into `{key}` slots; `cached: true` marks a reused decision.
 */
export type ReasonParams = Record<string, string | number | boolean>;

/** One tool definition dropped at a portable-Chat boundary (ADR-0033 amendment). */
export interface DroppedToolDef {
  type: 'builtin' | 'custom';
  name: string;
}

/** Session-level occurrence count for one dropped tool definition. */
export interface SessionDroppedTool extends DroppedToolDef {
  count: number;
}

/** Outcome of one request's protocol-native upstream chain snapshot (ADR-0062). */
export type NativeChainOutcome = 'disabled' | 'initialized' | 'attached' | 'rebased' | 'failed';

/** Per-request native-chain observation (counts and stable reason codes only). */
export interface NativeChainTraceResult {
  outcome: NativeChainOutcome;
  protocol?: string;
  reason?: string;
  restoredItems?: number;
  droppedNativeItems?: number;
  committed?: boolean;
  cleanupScopes?: number;
}

export interface NativeChainReasonCount {
  reason: string;
  count: number;
}

/** Session aggregate of native-chain activity, derived from traces. */
export interface SessionNativeChainSummary {
  requests: number;
  initialized: number;
  attached: number;
  rebased: number;
  failed: number;
  disabled: number;
  restoredItems: number;
  droppedNativeItems: number;
  committed: number;
  cleanupScopes: number;
  reasons: NativeChainReasonCount[];
}

export interface CompressionTrace {
  rtk?: { bytesBefore: number; bytesAfter: number; hits: number; kinds: string[] };
  headroom?: { tokensBefore: number; tokensAfter: number; tokensSaved: number; sessionReplayed: boolean };
  headroomSkippedReason?: string;
  caveman?: { level: string };
}

export interface SessionCompressionSkipReason {
  reason: string;
  count: number;
}

export interface SessionCompressionSummary {
  turns: number;
  rtkTurns: number;
  rtkSavedBytes: number;
  headroomTurns: number;
  headroomSavedTokens: number;
  headroomReplayedTurns: number;
  skippedTurns: number;
  skippedReasons: SessionCompressionSkipReason[];
  cavemanTurns: number;
}

// Mirrors backend ExecutionTrace (backend/src/trace/tracker.ts) returned by /api/admin/traces
export interface TraceRecord {
  /**
   * Gateway-owned id of this turn — unique per request, so it is the React
   * key / row identity. The caller's correlation value lives beside it as
   * `clientRequestId` and may repeat across rows (ADR-0021).
   */
  requestId: string;
  clientRequestId?: string;
  /** Gateway conversation entity id (ADR-0002). */
  sessionId: string;
  requestNumber: number;
  /**
   * Write-time turn identity (ADR-0024): the immutable, session-scoped turn
   * ordinal stamped by the admission gate. `null` = the request carried no
   * user prompt and belongs to no turn (one-shot helper calls). The detail
   * tree groups exchanges by it; it is never re-derived from prompt text.
   */
  turnIndex: number | null;
  timestamp: number;
  /** Client API-key identity (application) that drove this turn, when known. */
  apiKey?: CaptureKeyIdentity;
  request: {
    model: string;
    userPromptSummary: string;
    systemPromptBytes?: number;
    toolsSchemaBytes?: number;
    droppedCacheMarkers?: number;
    /** Compression stages that ran on the served candidate. */
    compression?: CompressionTrace;
    degradedToolResultParts?: number;
    /** Media parts replaced with honest omitted placeholders when no capable model existed (ADR-0064). */
    degradedMediaParts?: number;
    degradedMediaKinds?: string[];
    /** Portable-Chat tool definitions the served wire dropped (count + names). */
    droppedToolDefs?: number;
    droppedTools?: DroppedToolDef[];
    midConversationSystemCount?: number;
    midConversationSystemPlacement?: 'mid-conversation' | 'fold' | 'clear-at-expired';
    messageCount: number;
    hasSystemPrompt: boolean;
    hasToolsOrSchema: boolean;
    /**
     * INBOUND stream tag: the response shape this turn actually wrote
     * (`true` = SSE). May be true while the client asked JSON — `client.mode:
     * always` forces a streamed answer. Absent on traces written before the
     * tag existed.
     */
    clientStream?: boolean;
    /**
     * INBOUND protocol id the client addressed (`openai-chat` =
     * chat/completions, `anthropic-messages`, `openai-responses`,
     * `google-gemini`). Legacy traces are normalized at the backend read
     * boundary (`persist.ts`). Absent on pre-tag traces.
     */
    inboundWire?: 'openai-chat' | 'anthropic-messages' | 'openai-responses' | 'google-gemini';
  };
  routing: {
    targetTier: 'lite' | 'plus' | 'pro' | 'ultra';
    confidence: number;
    reason: string;
    /** Machine-readable reason vocabulary (see frontend/src/lib/reason.ts). Absent on legacy trace rows. */
    reasonCode?: string;
    reasonParams?: ReasonParams;
    sessionRatchetApplied: boolean;
    /** Tier provenance (ADR-0001 §1); absent on legacy rows. */
    decisionSource?: 'forced' | 'mode' | 'route_entry' | 'combo' | 'judge_prior' | 'default' | 'session_pinned';
    isPrimary?: boolean;
    priorSignal?: { tier: 'lite' | 'plus' | 'pro' | 'ultra'; confidence: number };
  };
  execution: {
    modelUsed: string;
    provider: string;
    tierUsed: 'lite' | 'plus' | 'pro' | 'ultra';
    latencyMs: number;
    /** Time to first forwarded chunk of the committed attempt; undefined = turn never streamed. */
    ttftMs?: number;
    /** Decode window (first chunk → stream drained) — the decode-TPS denominator; undefined as above. */
    genMs?: number;
    /** Total time in felt pauses (gaps ≥1 s between chunks carrying output the client received); undefined = no measurable gap. */
    stalledMs?: number;
    fallbackOccurred: boolean;
    fallbackReason?: string;
    failoverOccurred?: boolean;
    failoverAttempts?: number;
    failoverPath?: string[];
    /**
     * Chain members stood down WITHOUT a dial (ADR-0033 amendment): the request
     * could not be encoded on the wire that member would have dialed, which is a
     * fact about (wire × request) that a retry cannot change — so no attempt,
     * limiter slot or breaker canary was spent on them. Absent when every member
     * was dialable (an empty array is never recorded).
     */
    structuralSkips?: Array<{ model: string; wire: string; code: string; message: string }>;
    inplaceRetries?: number;
    /**
     * Thinking-effort observability (mirrors backend ExecutionTrace):
     * the level the client asked for (absent = field omitted), the level
     * actually served after translation/capability clamp, and the
     * served-below-asked flag. Absent on traces recorded before these
     * fields existed.
     */
    requestedEffort?: ReasoningEffort;
    actualEffort?: ReasoningEffort;
    reasoningDegraded?: boolean;
    /** Signed reasoning / tool-call items the chat surface stripped on the
     *  output direction (ADR-0033 amendment). Absent when nothing was stripped
     *  or the inbound was not chat. */
    strippedSignatures?: number;
    /** Protocol-native upstream chain snapshot outcome (ADR-0062). */
    nativeChain?: NativeChainTraceResult;
    /** WHO authored the ask (ADR-0012): 'client' or a gateway decision
     *  (judge / entry / directive / model default; legacy rows from the
     *  retired retry-escalation ladder may still read 'escalation' — display
     *  only). Absent on old rows. */
    effortSource?: 'client' | 'judge' | 'entry' | 'directive' | 'default' | 'escalation';
    /**
     * OUTBOUND stream tag of the served attempt: `'sse'` = the upstream SSE
     * reader ran, `'buffered'` = one buffered provider call. `'sse'` with
     * `request.clientStream: false` is the accumulate mode (a stream the
     * gateway drained and answered as JSON). Absent on legacy traces.
     */
    upstreamStream?: 'sse' | 'buffered';
    /**
     * OUTBOUND protocol wire the served attempt executed on (a canonical
     * protocol id: `openai-chat` / `openai-responses` / `anthropic-messages` /
     * `google-gemini` / `systemone`, or a plugin-declared wire). Distinct from
     * `request.inboundWire` unless the turn is a passthrough. Absent on
     * legacy traces.
     */
    wireKind?: string;
    /**
     * Outbound egress of the SERVED attempt (mirrors backend ExecutionTrace):
     * `'direct'` = straight out of the machine, `'proxy'` = through the
     * outbound proxy whose redacted endpoint rides in `egressProxy`. Absent on
     * legacy rows and on transports that do not report a dial base (plugin
     * executors) — UNKNOWN, never rendered as direct.
     */
    egress?: 'direct' | 'proxy';
    /** Redacted `scheme://host:port` of the outbound proxy; only with `egress: 'proxy'`. */
    egressProxy?: string;
  };
  finops: {
    inputTokens: number;
    outputTokens: number;
    cachedTokens: number;
    /** Actual cost (USD) recorded at request time. Absent when the serving
     *  model carried no price — unknown, NOT free. */
    costUsd?: number;
  };
}

// Mirrors backend capture types (backend/src/capture/recorder.ts)

/**
 * Stable identity of a client API key (mirrors backend CaptureKeyIdentity):
 * id + application name only, never the token value.
 */
export interface CaptureKeyIdentity {
  id: string;
  name: string;
}

export interface CaptureStatus {
  enabled: boolean;
  dir: string;
  retentionDays: number;
  maxTotalMB: number;
  maxBodyBytes: number;
  maxSessionMB: number;
  storeMedia: boolean;
  redactSecrets: boolean;
  totalBytes: number;
  dateCount: number;
}

/** Wire spec for POST /api/admin/capture/replay (mirrors frontend/src/lib/curl.ts ReplaySpec). */
export interface ReplaySpec {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
  provider?: string;
  model?: string;
}

export type CaptureReplayResult =
  | { status: 'loading' }
  | {
    status: 'ok';
    statusLine: string;
    headers: Record<string, string>;
    body: string;
    truncated: boolean;
    /** ms from dispatch to the status/headers event (first byte). */
    ttfbMs: number;
    /** ms from dispatch to stream end. */
    totalMs: number;
  }
  | { status: 'error'; message: string };

/** NDJSON stream events emitted by POST /api/admin/capture/replay. */
export type CaptureReplayStreamEvent =
  | { type: 'status'; statusLine: string; headers: Record<string, string> }
  | { type: 'chunk'; text: string }
  | { type: 'end'; truncated: boolean }
  | { type: 'error'; message: string };

export interface CaptureDateRow {
  date: string; // YYYY-MM-DD
  sessions: number;
  bytes: number;
}

export interface CaptureSessionRow {
  file: string;
  sessionId: string;
  bytes: number;
  mtimeMs: number;
  /** Total captured REQUESTS in this archive (ADR-0024 request layer). */
  requests: number;
  /** Requests with an error outcome. */
  failed: number;
  lastStatus?: 'ok' | 'error';
  /** First user-message text of the session (backend-extracted, capped) */
  preview?: string;
  /** DISTINCT client API-key identities (applications) behind this archive,
   *  in write order — first element is the display anchor; more than one
   *  entry means the app rotated keys mid-session. */
  apiKeys?: CaptureKeyIdentity[];
  /**
   * Deterministic conversation key seen on this archive (first occurrence).
   * Stable across session-id churn — regroups a conversation split by
   * per-turn cold-start mints. Absent on key-less / legacy archives.
   */
  conversationKey?: string;
  /**
   * All date dirs (newest first) holding this session's archive — present
   * ONLY when the conversation spans >1 date (crossed midnight; same file
   * name is sharded by write-time date). Mirrors backend
   * listSessionsWithSpans.
   */
  spanDates?: string[];
  /**
   * Inbound protocol discriminator from the first client-request event's
   * request line (backend CaptureSessionRow.protocol). Every recognized
   * surface is labeled explicitly — chat included. Undefined = a legacy
   * archive without request lines or an unrecognized path (unbadged).
   */
  protocol?: 'openai-chat' | 'anthropic-messages' | 'openai-responses' | 'google-gemini' | 'systemone';
}

/** One date-dir fragment of a stitched (cross-midnight) conversation read. */
export interface CaptureFragmentRow {
  date: string;
  file: string;
  /** Requests contributed by this shard. */
  requests: number;
}

/** One archive hit for a session id: coordinates only (date dir + file name) */
export interface CaptureSessionMatch {
  date: string;
  file: string;
}

/** UTF-8 text, or hex for binary payloads. Mirrors backend `WireBody`. */
export type WireBody = string | { hex: string };

/** Byte-faithful wire snapshot of ONE side of ONE HTTP exchange. */
export interface RawWireCapture {
  requestLine: string;
  requestHeaders: Record<string, string>;
  requestBody: WireBody;
  responseLine: string;
  status: number;
  responseHeaders: Record<string, string>;
  responseBody: WireBody;
}

export interface CaptureEvent {
  id: string;
  ts: number;
  eventType: 'http-exchange';
  /** Every schema-2 archive line carries 2. */
  schema: 2;
  direction: 'client' | 'upstream';
  phase: 'request' | 'response';
  /** Write-time turn identity, copied onto EVERY event of the request. */
  turnIndex: number | null;
  isPromptStart: boolean;
  turnDecision:
    | 'new_prompt'
    | 'continuation'
    | 'ambiguous_compaction'
    | 'compaction_handover'
    | 'no_prompt';
  /** 1-based attempt ordinal within (requestId, direction). */
  attempt: number;
  /** One HTTP request/response pair shares one exchangeId. */
  exchangeId: string;
  clientRequestId?: string;
  /** Gateway REQUEST id (ADR-0021) — the exact join key. */
  requestId: string;
  /** The provider's own response id, when its wire exposes one. */
  upstreamRequestId?: string;
  sessionId: string;
  /**
   * Deterministic conversation key (content-addressed sha256 of apiKey identity +
   * first user message). Stable across session-id churn and restarts — the join
   * key that regroups a conversation even when zero-header resolution minted a
   * fresh session id mid-loop. Absent on key-less / legacy archives.
   */
  conversationKey?: string;
  model: string;
  status: 'ok' | 'error' | 'pending';
  wire: RawWireCapture;
  routing?: {
    tierUsed?: string;
    modelUsed?: string;
    provider?: string;
    fallbackOccurred?: boolean;
    failoverPath?: string[];
  };
  /** Client API-key identity of the owning turn (id + app name, never the token). */
  apiKey?: CaptureKeyIdentity;
  error?: string;
  /** Redacted proxy origin when the upstream call went through a proxy (upstream events only). */
  proxy?: string;
  /** Why this exchange happened when it is NOT ordinary turn traffic. 'judge' = the routing judge's decision-model call. Absent = ordinary traffic. */
  purpose?: 'judge';
  /**
   * SSE tag for THIS phase (mirrors the backend event). On a REQUEST event:
   * the body asked for a streamed answer (client side: the caller's `stream`
   * flag; upstream side: the `stream:true` the gateway actually sent). On a
   * CLIENT RESPONSE event: the gateway wrote an SSE body. Absent when the
   * protocol carries no such signal (pre-tag archives) — never guessed from
   * a content-type string.
   */
  stream?: boolean;
  truncated?: boolean;
  /**
   * Completion-token total derived at read time from the response body (last
   * usage occurrence). Present on server responses so metadata-only reads
   * (bodies=none) still render per-request tok/s chips without the body.
   */
  completionTokens?: number;
  /** Epoch ms of the first streamed body chunk (streamed exchanges only). */
  firstByteTs?: number;
  /**
   * Display-only flattened last user message, capped. Stamped on the
   * prompt-start client-request event at write time so metadata-only reads
   * (bodies=none) can render a prompt. It NEVER decides a turn boundary —
   * `turnIndex` / `isPromptStart` do.
   */
  promptSummary?: string;
}

/** The two HTTP directions of one request: client ↔ gateway, gateway ↔ provider. */
export type CaptureExchangeDirection = 'client' | 'upstream';

/**
 * ONE HTTP exchange = one request event + its response event, paired by
 * `exchangeId`. A request owns 2-N of these (client, upstream, every failover
 * attempt, the routing judge decision pair). `attempt` is 1-based within
 * `(requestId, direction, purpose)`; no hop is ever overwritten.
 */
export interface CaptureExchange {
  direction: CaptureExchangeDirection;
  attempt: number;
  exchangeId: string;
  /** `judge` marks the routing judge decision pair (an upstream-direction exchange). */
  purpose?: 'judge';
  request?: CaptureEvent;
  response?: CaptureEvent;
  /** response.ts - request.ts (whole exchange duration). */
  latencyMs?: number;
  /** firstByteTs - request.ts (streamed replies only). */
  ttftMs?: number;
  /** response.ts - firstByteTs (decode window). */
  genMs?: number;
  /**
   * SSE tag of the REQUEST side: the client's ask (client direction) or the
   * transport the gateway actually sent (upstream direction). Absent on archives
   * written before the tag existed.
   */
  requestStream?: boolean;
  /**
   * SSE tag of the RESPONSE side (client direction): true iff the gateway wrote
   * an SSE body. Undefined for upstream direction (their transport is the request
   * tag) and for pre-tag archives.
   */
  responseStream?: boolean;
}

/** One REQUEST: every HTTP exchange sharing one `requestId`. ADR-0024. */
export interface CaptureRequest {
  requestId: string;
  clientRequestId?: string;
  sessionId: string;
  model: string;
  /** Immutable, session-scoped write-time turn ordinal. `null` = no turn. */
  turnIndex: number | null;
  isPromptStart: boolean;
  turnDecision:
    | 'new_prompt'
    | 'continuation'
    | 'ambiguous_compaction'
    | 'compaction_handover'
    | 'no_prompt';
  /** Display-only prompt text, present on the prompt-start request. */
  promptSummary?: string;
  /** 1-based REQUEST ordinal inside the read window (the pager's unit). */
  requestNumber?: number;
  /** Every exchange of this request, in wire order. Never last-write-wins. */
  exchanges: CaptureExchange[];
  error?: string;
}

/**
 * The last exchange of one direction — the one that served the client. Omit
 * `purpose` for the ordinary exchange; pass `'judge'` for the decision pair.
 */
export function primaryExchange(
  request: CaptureRequest,
  direction: CaptureExchangeDirection,
  purpose?: 'judge'
): CaptureExchange | undefined {
  let found: CaptureExchange | undefined;
  for (const ex of request.exchanges ?? []) {
    if (ex.direction !== direction) continue;
    if (purpose === undefined ? ex.purpose !== undefined : ex.purpose !== purpose) continue;
    if (!found || ex.attempt >= found.attempt) found = ex;
  }
  return found;
}

export function exchangeEvent(
  request: CaptureRequest,
  direction: CaptureExchangeDirection,
  phase: 'request' | 'response',
  purpose?: 'judge'
): CaptureEvent | undefined {
  return primaryExchange(request, direction, purpose)?.[phase];
}

/**
 * UI PROJECTION ONLY. The console's chips, transcript and timeline need the
 * SERVING transport of each exchange; `exchanges[]` above remains the complete,
 * authoritative list and the drawer renders its tabs from it. This projection
 * never decides a turn boundary and never invents a failover hop.
 */
export interface CaptureRequestView extends CaptureRequest {
  clientRequest?: CaptureEvent;
  clientResponse?: CaptureEvent;
  upstreamRequest?: CaptureEvent;
  upstreamResponse?: CaptureEvent;
  decisionRequest?: CaptureEvent;
  decisionResponse?: CaptureEvent;
  clientLatencyMs?: number;
  clientTtftMs?: number;
  clientGenMs?: number;
  upstreamLatencyMs?: number;
  upstreamTtftMs?: number;
  upstreamGenMs?: number;
  decisionLatencyMs?: number;
  decisionTtftMs?: number;
  decisionGenMs?: number;
}

/** One pure projection from the canonical wire object. */
export function toCaptureRequestView(raw: CaptureRequest): CaptureRequestView {
  const view: CaptureRequestView = {
    ...raw,
    exchanges: Array.isArray(raw.exchanges) ? raw.exchanges : [],
    clientRequest: exchangeEvent(raw, 'client', 'request'),
    clientResponse: exchangeEvent(raw, 'client', 'response'),
    upstreamRequest: exchangeEvent(raw, 'upstream', 'request'),
    upstreamResponse: exchangeEvent(raw, 'upstream', 'response'),
    decisionRequest: exchangeEvent(raw, 'upstream', 'request', 'judge'),
    decisionResponse: exchangeEvent(raw, 'upstream', 'response', 'judge'),
  };
  const client = primaryExchange(raw, 'client');
  const upstream = primaryExchange(raw, 'upstream');
  const decision = primaryExchange(raw, 'upstream', 'judge');
  if (client) {
    view.clientLatencyMs = client.latencyMs;
    view.clientTtftMs = client.ttftMs;
    view.clientGenMs = client.genMs;
  }
  if (upstream) {
    view.upstreamLatencyMs = upstream.latencyMs;
    view.upstreamTtftMs = upstream.ttftMs;
    view.upstreamGenMs = upstream.genMs;
  }
  if (decision) {
    view.decisionLatencyMs = decision.latencyMs;
    view.decisionTtftMs = decision.ttftMs;
    view.decisionGenMs = decision.genMs;
  }
  return view;
}

/** One TURN over the WHOLE archive, indexed by its write-time `turnIndex`. */
export interface CaptureTurnIndexEntry {
  /** Immutable, session-scoped write-time turn ordinal. */
  turnIndex: number;
  /** New user message that opened the turn. */
  prompt?: string;
  /** Request send time (epoch ms) of the turn's first request. */
  startTs?: number;
  /** Requests in this turn (prompt request + tool-loop hops). */
  requests: number;
  firstRequest: number;
  lastRequest: number;
}

/** Exact whole-archive totals + the write-time turn index. */
export interface CaptureArchiveSummary {
  requests: number;
  fragments: number;
  turns: CaptureTurnIndexEntry[];
}

// Mirrors backend SessionRow (backend/src/session/session-row.ts) — the console
// session-row CONTRACT, not the internal ConversationSession: a row is an
// execution view, so `pinnedModel`/`pinnedProvider` (routing anchors) and
// session `origin` are absent by design.
/** One message node in a stored session's derived tree (ADR-0038 §8). */
export interface SessionTreeNode {
  id: string;
  parentId: string | null;
  kind: 'user' | 'assistant' | 'tool_call' | 'tool_result' | 'reasoning' | 'system' | 'image' | 'other';
  item: Record<string, unknown>;
  commitId: string;
  ts: number;
  /**
   * Monotonic creation order across the whole tree. The ONLY correct sort key for
   * a list reading: `ts` is per-turn (every item of a turn shares it) and `id` is
   * a Merkle hash.
   */
  seq: number;
  /** Content-addressed media keys this node references (served by the media route). */
  media?: string[];
}

/** One commit (one stored snapshot record) as a chain link in the derived tree. */
export interface SessionTreeCommit {
  id: string;
  turnIndex: number | null;
  ts: number;
  /** How the turn ended: `completed` | `aborted` | `failed` (ADR-0040). */
  outcome: 'completed' | 'aborted' | 'failed';
  abortReason?: 'client-abort' | 'upstream-error' | 'client-native-error';
  inputCount: number;
  inputNodes: string[];
  outputNodes: string[];
  /** False = this record did not extend its predecessor (branch/regenerate/compaction). */
  extendsPrevious: boolean;
  /** True = the input RETREATED (aligned with a non-empty prefix and stopped before the last replayable base item) — a revert/edit-resend. */
  reverted: boolean;
  branchDepth: number;
}

/** The derived message tree the console renders as list or tree. */
export interface SessionMessageTree {
  object: 'session_message_tree';
  sessionId: string;
  incomplete: { reason: string; turnIndex: number | null } | null;
  branched: boolean;
  roots: string[];
  commits: SessionTreeCommit[];
  nodes: Record<string, SessionTreeNode>;
  media: Record<string, { sha256: string; ext: string; mediaType: string; bytes: number }>;
}

/** Structural sections of ONE stored request's context (mirrors backend
 *  `ContextCategoryKey`, backend/src/snapshot/context-breakdown.ts). */
export type ContextCategoryKey =
  | 'system'
  | 'userMessages'
  | 'assistantMessages'
  | 'thinking'
  | 'toolCalls'
  | 'toolResults'
  | 'tools'
  | 'other';

export interface ContextBreakdownRow {
  /** Category key, tool name (toolResults children) or ToolDef.type (tools children). */
  key: string;
  bytes: number;
  /** Estimated from UTF-8 bytes (≈ PROMPT_BYTES_PER_TOKEN), never a real tokenizer. */
  tokens: number;
  items: number;
}

export interface ContextBreakdownCategory extends ContextBreakdownRow {
  key: ContextCategoryKey;
  children?: ContextBreakdownRow[];
}

/** Session-level gateway compression counts over the trace ring. */
export interface SessionCompressionStats {
  /** Requests compressed by at least one gateway stage. */
  compressedTurns: number;
  rtkTurns: number;
  headroomTurns: number;
  cavemanTurns: number;
  /** Requests where the optional headroom stage failed open. */
  skippedTurns: number;
}

/** One stored request's context breakdown (`GET /api/admin/sessions/:id/context`). */
export interface SessionContextBreakdown {
  object: 'session_context';
  sessionId: string;
  requestId: string;
  turnIndex: number | null;
  timestamp: number;
  model: string;
  /** Provider-reported prompt tokens of this request (post-gateway-compression). */
  usedTokens: number | null;
  /** Served model's declared context window; null when unknown. */
  windowTokens: number | null;
  usedPercent: number | null;
  freeTokens: number | null;
  estimatedTokens: number;
  mediaParts: number;
  compressed: boolean;
  /**
   * Client context compactions observed in the session's traces: requests whose
   * turn decision is `compaction_handover` or `ambiguous_compaction`.
   */
  compactionCount: number;
  /** Gateway compression counts over the session's traces. */
  gatewayCompression: SessionCompressionStats;
  categories: ContextBreakdownCategory[];
}

/** Clients a stored session can be migrated into (ADR-0039). */
export type SessionHandoffTarget = 'pi' | 'omp' | 'opencode' | 'claude' | 'codex' | 'gemini-cli' | 'qwen-code';

/** Targets downloadable as a session JSONL (opencode falls back to pi). */
export type SessionHandoffExportTarget = 'pi' | 'omp' | 'claude' | 'codex' | 'gemini-cli' | 'qwen-code';

/**
 * Migration modes (ADR-0039 §8): `fork` = full verbatim branch; `compact` =
 * a picked model summarizes the conversation (agent-style compaction) and the
 * summary replaces it; `trim` = mechanical trimming, no model calls.
 */
export type SessionHandoffMode = 'fork' | 'compact' | 'trim';

/** What a non-fork mode did (ADR-0039 §8), discriminated by `kind`. */
export type SessionHandoffCompression =
  | {
      kind: 'trim';
      thinkingParts: number;
      imageParts: number;
      truncatedToolResults: number;
      charsBefore: number;
      charsAfter: number;
    }
  | { kind: 'compact'; model: string; messagesBefore: number; charsBefore: number; charsAfter: number };

export interface SessionHandoffPreview {
  object: 'session_handoff_preview';
  sessionId: string;
  target: SessionHandoffTarget;
  workingDir: string;
  incomplete: { reason: string; turnIndex: number | null } | null;
  messages: number;
  branches: number;
}

export interface SessionHandoffResult {
  status: 'ok';
  target: SessionHandoffTarget;
  mode: SessionHandoffMode;
  sessionId: string;
  location: string;
  messages: number;
  skippedMedia: string[];
  compression: SessionHandoffCompression | null;
}

/**
 * Per-model slice of a session's recorded spend (trace-derived, never routing
 * state). Present only when the session served MORE THAN ONE model — a
 * single-model session's total already says everything, so the polled list
 * stays lean. Mirrors the backend `SessionModelCostRow`.
 */
export interface SessionModelCostRow {
  /** Registered id exactly as served (`provider/model`, or a bare id). */
  model: string;
  /** Exchanges served by this model. */
  requests: number;
  /** Cost of this model's requests that could be priced; see `unpricedRequests`. */
  costUsd: number;
  /** Requests on this model whose price was unknown — excluded from `costUsd`. */
  unpricedRequests: number;
}

/**
 * Lightweight session projection for the console chronology rail: the rail
 * needs every filtered session (to compute a target's page index) but only a
 * few display fields, so the summary mode of `GET /api/admin/sessions`
 * (`?summary=1`) returns this shape instead of the full `SessionRecord`. Field
 * semantics match `SessionRecord`; nullable fields use `null` (not absent) so
 * the rail can branch without `in` checks.
 */
export interface SessionSummary {
  id: string;
  createdAt: number;
  lastActiveAt: number;
  maxTier: 'lite' | 'plus' | 'pro' | 'ultra';
  internal: boolean;
  agentRole: SessionRecord['agentRole'] | null;
  parentSessionId: string | null;
  firstUserMessage: string | null;
  clientFamilies: { id: string; label: string }[];
}

export interface SessionRecord {
  id: string;
  /** Gateway-internal loopback row (reserved `ocr-internal:` session id —
   *  console translation/probe calls). Always derived by the backend from the
   *  id, true on live and trace-reconstructed rows alike. Hidden from the
   *  sessions list by default (hideInternal). */
  internal: boolean;
  maxTier: 'lite' | 'plus' | 'pro' | 'ultra';
  /**
   * How the client addressed this session's turns, derived from its traces:
   * 'auto' (ratchet owns the tier), 'explicit' (client named a model — no tier
   * lock to show), 'combo' (the composition IS the decision), 'mixed'. Always
   * present: both row builders derive it, so there is no fallback path.
   */
  entryMode: 'auto' | 'explicit' | 'combo' | 'mixed';
  /**
   * Trace-derived routing authority for the session's primary turns: 'manual'
   * (client pinned model/tier, combo, global mode pin or directive), 'auto'
   * (experience table, judge or default tier), 'mixed', or null when no primary
   * decision trace survives.
   */
  decisionMode: 'manual' | 'auto' | 'mixed' | null;
  /**
   * Which side minted `id`. 'client' = the id was adopted verbatim from the
   * client (explicit session header, embedded metadata.user_id, request.user or
   * a vendor x-<app>-session-id header); 'gateway' = the gateway minted it
   * (cold start / content anchor / alias). Null when no trace records a lookup
   * type, so the console prints the id alone instead of guessing.
   */
  idSource: 'gateway' | 'client' | null;
  /** Root conversation id: this id for an ordinary session, the root for a subagent branch. */
  rootSessionId: string;
  /** `main` for an ordinary conversation; `subagent` for a gen_ai.agent.id-scoped branch. */
  agentRole: 'main' | 'subagent';
  /** Parent conversation of a subagent branch; absent for a root session. */
  parentSessionId?: string;
  /** `gen_ai.agent.id` that owns this subagent branch. */
  agentId?: string;
  /** Placeholder parent created before its child's first routed turn. */
  placeholder?: boolean;
  /**
   * Current model = the registered id of the model that actually served this
   * session's last turn, exactly as registered: `provider/model` for
   * catalog/tier-derived models, a bare id for hand-configured ones. Pure
   * execution semantics: the routing pin is gateway-internal state and never
   * surfaces in console rows, so live and trace-reconstructed rows report the
   * same field. Null only when the row has no trace at all.
   */
  currentModel: string | null;
  /** The provider that served that turn — authoritative for both id shapes
   *  (a bare id carries no prefix to split); null exactly when currentModel is. */
  currentProvider: string | null;
  createdAt: number;
  lastActiveAt: number;
  turnCount: number;
  /** Tier history in call order. Part of the admin payload; the console table
   *  does not render it (no per-tier trail column yet). */
  historyTiers: string[];
  traceCount: number;
  /**
   * Credential this session is pinned to, as its
   * display-safe sha256 prefix. Live sessions only (a trace-reconstructed
   * session has no routing state to report), absent when never bound.
   */
  boundKeyHashPrefix?: string;
  /** Epoch ms of the bind/rebind. */
  boundAt?: number;
  /**
   * Operator label of the bound credential, resolved server-side from the
   * live registry chain. Absent = unlabeled or the credential left the chain —
   * render `boundCredentialMaskedKey`, else `boundKeyHashPrefix`.
   */
  boundCredentialLabel?: string;
  /**
   * Display-safe masked form of the bound credential's key, resolved
   * server-side from the live registry chain. Shown when `boundCredentialLabel`
   * is absent (before falling back to `boundKeyHashPrefix`).
   */
  boundCredentialMaskedKey?: string;
  /**
   * True when the bound credential is this machine's own CLI login: its name is fixed
   * and it has no stored label, so `boundCredentialLabel` is absent for it and the
   * prefix fallback would be wrong.
   */
  boundCredentialMachineLogin?: boolean;
  /** Requests whose model differs from the previous request (chronological). */
  switchCount: number;
  /** Cumulative input tokens across the session's traces. */
  inputTokens: number;
  /** Cumulative output tokens across the session's traces. */
  outputTokens: number;
  /** Cumulative cache-read input tokens across the session's traces. */
  cachedTokens: number;
  /** Cumulative recorded actual cost (USD) across the session's traces —
   *  priced turns only; see {@link unpricedTurns}. */
  costUsd: number;
  /** Turns whose model carried no price, excluded from `costUsd`. Non-zero
   *  means the total is a floor, not the session's real spend. */
  unpricedTurns: number;
  /** Per-model split of `requests` / `costUsd` (priced cost descending).
   *  Absent for a single-model session — see {@link SessionModelCostRow}. */
  byModel?: SessionModelCostRow[];
  /** Summed end-to-end latency (ms) across the session's traces. Part of the
   *  admin payload; the console renders per-turn latency instead. */
  totalLatencyMs: number;
  /** Output tokens summed over STREAMED traces only — the output-speed numerator. */
  genOutputTokens: number;
  /** Summed decode window (ms) over the same streamed traces — output-speed
   *  denominator, paired with genOutputTokens. */
  genMsSum: number;
  /** Streamed turns that reported a ttftMs — the percentile sample size. */
  ttftSamples: number;
  /**
   * Time to first token over streamed turns, as PERCENTILES (never a mean:
   * one cold start would dominate a short session). P50 = the typical wait,
   * P95 = the tail. Undefined when the session never streamed.
   */
  ttftP50Ms?: number;
  ttftP95Ms?: number;
  /**
   * Share (0..1) of the summed decode windows the client spent in felt pauses
   * — gaps ≥1 s between chunks carrying output (text, tool-call or reasoning
   * deltas), summed per streamed turn. A share, not a maximum: repeated
   * stutters and one long freeze land on the same scale, and answer length
   * does not skew it. Undefined when no turn produced a measurable gap.
   */
  stallRatio?: number;
  /** First user prompt of the session (backend-capped summary). */
  firstUserMessage?: string;
  /**
   * Latest turn's thinking-effort snapshot (ADR-0012 provenance included).
   * Display-only: effort floats per turn and is never a session-level lock,
   * so the UI words it as a "last turn" sample. Absent when the session has
   * no traces or the last trace predates the fields.
   */
  lastRequestedEffort?: ReasoningEffort;
  lastActualEffort?: ReasoningEffort;
  lastEffortSource?: 'client' | 'judge' | 'entry' | 'directive' | 'default' | 'escalation';
  lastReasoningDegraded?: boolean;
  /**
   * Summed FIXED-PREFIX bytes over the traces that measured one, and how many
   * traces that was. The prefix is the instruction text plus the tool
   * definitions — the part a conversation re-sends unchanged on every request.
   * Divide over `fixedPrefixTurns`, never over `traces`: `0`/`0` means
   * unmeasured (every trace predates the fields), which is not zero overhead.
   * See `docs/design/prefix-overhead.md`.
   */
  fixedPrefixBytes: number;
  fixedPrefixTurns: number;
  fixedPrefixInputTokens: number;
  /**
   * Cache controls (breakpoints or a request-level key) the CLIENT sent that the
   * served wire cannot use, summed over the traces that dropped at least one, plus
   * how many requests dropped one. ADR-0053: a control is DROPPED (never a 400)
   * when the carrier caches that prefix on its own or has no key-addressed cache —
   * so this pair is the operator's only evidence that a control went nowhere.
   * `0`/`0` means no request dropped any.
   */
  droppedCacheMarkers: number;
  droppedCacheTurns: number;
  /**
   * Non-text `tool_result` content parts the served wire's text-only tool slot
   * replaced with a `[<kind> omitted]` placeholder, summed over the traces that
   * degraded at least one, plus how many requests there were (ADR-0054 §4).
   * `0`/`0` means nothing was degraded.
   */
  degradedToolResultParts: number;
  degradedToolResultTurns: number;
  /** Media parts degraded to honest placeholders when no capable model existed (ADR-0064). */
  degradedMediaParts?: number;
  degradedMediaTurns?: number;
  /** Capabilities latched for the session's current content epoch (ADR-0064). */
  requiredCapabilities?: string[];
  /**
   * Portable-Chat tool definitions the served wire dropped (builtin/custom,
   * ADR-0033 amendment): total count, affected request count, and the unique
   * tools with occurrence counts. `0`/`0` means no request dropped any.
   */
  droppedToolDefs: number;
  droppedToolTurns: number;
  droppedTools: SessionDroppedTool[];
  /**
   * Signed reasoning / tool-call items the chat surface stripped on the output
   * direction (ADR-0033 amendment), summed over the traces that stripped at
   * least one, plus how many requests there were. `0`/`0` means nothing was
   * stripped.
   */
  strippedSignatures: number;
  strippedSignatureTurns: number;
  /** Protocol-native chain snapshot activity for this session (ADR-0062). */
  nativeChain: SessionNativeChainSummary;
  /** Gateway compression stage summary; legacy sessions report zero turns. */
  compression: SessionCompressionSummary;
  /** Distinct client API-key identities (applications) seen on this
   *  session's traces, write order — first element is the display anchor. */
  apiKeys?: CaptureKeyIdentity[];
  /** Distinct client User-Agent strings seen on this session's traces,
   *  write order (display-only fingerprint; forgeable, never identity). */
  clients?: string[];
  /**
   * Distinct client FAMILIES derived from `clients` (write order), the axis
   * the sessions filter uses. `id` is the backend machine key (`opencode`,
   * `claude-code`, `pi`, `unknown`, …), `label` the English fallback; the
   * console localizes known ids and shows the raw label otherwise.
   */
  clientFamilies?: { id: string; label: string; fingerprints: string[] }[];
  /**
   * Client-minted conversation ids seen on this session's turns, write order
   * (first = display anchor). The `id` field above remains the GATEWAY session
   * id; this is the other side of the mapping (ADR-0002 §1), rendered beside it
   * so both namespaces can be correlated. Absent when the client sent none.
   */
  clientRefs?: { kind: string; id: string }[];
}

// Mirrors backend UsageStatsSummary / getUsageStats grouping vocabulary.
export type UsageGroupBy =
  | 'key'
  | 'model'
  | 'provider'
  | 'tier'
  | 'effort'
  | 'wire'
  | 'client'
  | 'egress';

export interface UsageFilters {
  key?: string;
  /** Provider-less model-axis id; a full `provider/model` id is also accepted for legacy links and pins that provider. */
  model?: string;
  provider?: string;
  tier?: string;
  effort?: string;
  wire?: string;
  client?: string;
  egress?: string;
  session?: string;
}

export interface KeyUsageRow {
  id: string;
  name: string;
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  latencyMsSum: number;
  costUsd: number;
  /** Turns of this row whose model carried no price (excluded from `costUsd`). */
  unpricedRequests: number;
  /** Output tokens over STREAMED turns only — decode-TPS numerator. */
  genOutputTokens: number;
  /** Summed decode window (ms) over the same turns — decode-TPS denominator. */
  genMsSum: number;
  /** Turns of this row that needed resilience (fallback or failover). */
  degradedRequests: number;
}

/**
 * Generic group row returned under `rows` for every grouping axis. For the
 * `model` axis, `id`/`name` are the registered model key WITHOUT the provider
 * prefix (same model across providers merges into one row).
 */
export type UsageRow = KeyUsageRow;

/** Per-series slice inside one time bucket (for stacked bar charts). */
export interface UsageBucketSegment {
  id: string;
  name: string;
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
}

/** One series item in the window legend (sorted by total tokens descending). */
export interface UsageSeriesItem {
  id: string;
  name: string;
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
}

/** One time-bucket of the usage series (sparkline & stacked chart source); mirrors backend UsageBucketRow. */
export interface UsageBucketRow {
  /** Epoch-ms start of the bucket. */
  bucketStartMs: number;
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  latencyMsSum: number;
  /** Requests that needed resilience: fallback or failover fired. */
  degraded: number;
  /** Per-series slices when the request passed `seriesBy`. */
  breakdown?: UsageBucketSegment[];
}

export interface UsageHeatmapDay {
  date: string;
  startMs: number;
  endMs: number;
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  totalTokens: number;
  costUsd: number;
}

export interface UsageHeatmapResponse {
  status: string;
  spanDays: number;
  tzOffsetMin: number;
  startDate: string;
  endDate: string;
  totalTokens: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCachedTokens: number;
  totalRequests: number;
  dailyPeakTokens: number;
  dailyPeakDate: string | null;
  activeDays: number;
  days: UsageHeatmapDay[];
}

export interface UsageStatsResponse {
  status: string;
  groupBy: UsageGroupBy;
  totals: {
    requests: number;
    inputTokens: number;
    outputTokens: number;
    cachedTokens: number;
    avgLatencyMs: number;
    /** Cost of the requests that could be priced; see {@link unpricedRequests}. */
    costUsd: number;
    /** Requests whose model carried no price, excluded from `costUsd`.
     *  Non-zero means the total is a floor, not the window's real spend. */
    unpricedRequests: number;
    /** Same streamed-turns-only pairing as KeyUsageRow, window-wide. */
    genOutputTokens: number;
    genMsSum: number;
    /** Windowed requests that needed resilience (fallback or failover fired). */
    degradedRequests: number;
  };
  rows: UsageRow[];
  /** Per-API-key rows (same filtered population, API-key axis). */
  keys: KeyUsageRow[];
  /** Time series, oldest first, when the request passed `bucketMs`; zero-filled. */
  buckets?: UsageBucketRow[];
  /** Legend series when the request passed `seriesBy`, sorted by total tokens desc. */
  seriesBy?: UsageGroupBy;
  series?: UsageSeriesItem[];
  /** Distinct active group count per dimension over the same filtered window. */
  dimensionCounts?: Record<UsageGroupBy, number>;
}

export interface TierPoolModel {
  id: string;
  provider: string;
  upstreamModel?: string;
  priority?: number;
  isDefaultInTier: boolean;
  inputPrice?: number;
  outputPrice?: number;
  healthy: boolean;
  weight: number;
  reason?: { admitted: boolean; excludeReason?: string; priceLabel?: string; notes: string[]; tiers: string[] };
}

export interface TierPoolInfo {
  pool: TierPoolModel[];
  excluded: { id: string; reason: string }[];
}

export interface TierPoolsResponse {
  status: string;
  pools: Record<string, TierPoolInfo>;
  membershipModes?: Record<string, 'auto' | 'manual'>;
  autoVerdicts?: { id: string; admitted: boolean; excludeReason?: string; priceLabel?: string; tiers: string[]; notes: string[] }[];
  /** resolved member lists (post-sanitize) — the routing source of truth */
  members?: Record<string, TierMemberRule[]>;
}

/** tier member rule — mirrors backend config/types.ts TierMemberRule. */
export interface TierMemberRule {
  pattern: string;
  weight?: number;
  /** thinking-level translation (client requested → upstream); '' / missing = passthrough */
  effortMap?: Record<string, string>;
}

/** Dry-run save-check warnings: orphan rule / dead combo / window below the rung. */
export interface TierCheckWarning {
  kind: 'overlap' | 'orphan' | 'deadCombo' | 'windowBelowRung';
  tiers?: string[];
  count?: number;
  sampleIds?: string[];
  tier?: string;
  pattern?: string;
  /** windowBelowRung: the member id whose real window is below its rung. */
  model?: string;
  window?: number;
  rung?: number;
}

export interface ComboMemberView {
  id: string;
  weight: number;
  registered: boolean;
  provider?: string;
  tier?: string;
  inputPrice?: number;
  outputPrice?: number;
  breakerState?: 'CLOSED' | 'OPEN' | 'HALF_OPEN' | string;
  /** thinking-level translation for THIS member (client requested → upstream); missing level = passthrough */
  effortMap?: Partial<Record<ReasoningEffort, ReasoningEffort>>;
}

export interface ComboView {
  id: string;
  active?: boolean;
  disabled?: boolean;
  selection: SelectionStrategy;
  members: ComboMemberView[];
  note?: string;
}

export interface CombosResponse {
  status: string;
  combos: ComboView[];
}

/** Result of the combo end-to-end test (POST /api/admin/combos/:id/test).
 * Mirror of the console contract — machine fields only; the page composes the
 * display. `ok:false` is a real test outcome (chain exhausted, member
 * rejected); precondition failures (inactive id) throw OcApiError instead. */
export interface ComboTestResult {
  status: string;
  ok: boolean;
  combo: string;
  modelUsed?: string;
  latencyMs?: number;
  failoverOccurred?: boolean;
  failoverPath?: string[];
  servedCredentialPrefix?: string;
  httpStatus?: number;
  error?: string;
}

/** Result of the tier end-to-end test (POST /api/admin/tiers/:tier/test).
 * Same fields as ComboTestResult but keyed by `tier`. ok:false is a real test
 * outcome (chain exhausted, every member rejected); an unknown tier name is a
 * precondition that throws OcApiError with reasonCode instead. */
export interface TierTestResult {
  status: string;
  ok: boolean;
  tier: string;
  modelUsed?: string;
  latencyMs?: number;
  failoverOccurred?: boolean;
  failoverPath?: string[];
  servedCredentialPrefix?: string;
  httpStatus?: number;
  error?: string;
}

export interface LogLine {
  raw: string;
  level?: 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal';
  levelNum?: number;
  time?: number;
  msg?: string;
}

export interface LogsResponse {
  status: string;
  file: string;
  exists: boolean;
  size: number;
  mtimeMs: number;
  lines: LogLine[];
}

export type TierName = 'lite' | 'plus' | 'pro' | 'ultra';

/* ─── Route-entry experience table (ADR-0011, admin API client) ─────────── */

export type RouteEntrySource = 'judge_confident' | 'human';

export interface RouteEntryRow {
  promptHash: string;
  /** First 200 chars of the prompt (absent when snippetEnabled=off). */
  snippet?: string;
  tier: TierName;
  effort?: string;
  source: RouteEntrySource;
  confidence: number;
  hitCount: number;
  sessionCount: number;
  createdAt: number;
  updatedAt: number;
  /**
   * The criteria variant a LEARNED row belongs to — its identity: the row is
   * served only while a request resolves to this variant (ADR-0001 §4a).
   * Absent on a human row, which answers every variant.
   */
  criteriaProfile?: CriteriaProfile;
}

export interface RouteEntriesGateState {
  enabled?: boolean;
  snippetEnabled?: boolean;
  maxEntries?: number;
}

export interface RouteEntriesListResponse {
  status: 'ok';
  rows: RouteEntryRow[];
  total: number;
  offset: number;
  limit: number;
  gate: RouteEntriesGateState;
  /** The CONFIGURED `routing.auto.workProfile` — each request resolves its
   *  criteria variant from it (`auto` resolves per request). Optional because a
   *  console can be served by an older gateway that does not send it; the page
   *  already guards on its presence. */
  workProfile?: WorkProfile;
}

/* ─── Environments ("book-sets" — admin API client) ────────────── */

export type AdminEnvType = 'regular' | 'sandbox';

/** POST /api/admin/environments seeding templates (backend create route enum). */
export type AdminEnvTemplate = 'blank' | 'copy-current' | 'copy-default';

/** One row of GET /api/admin/environments (backend EnvInfo + route extras). */
export interface AdminEnvironment {
  name: string;
  type: AdminEnvType;
  dir: string;
  configPath: string;
  createdAt: string | null;
  description?: string;
  /** Import provenance stamped by the backend import route (structured, locale-free). */
  importedFrom?: { name: string; appVersion: string };
  /** Backend's active flag (== current pointer resolves to this env). */
  active: boolean;
  /** Next boot resolves to this env (pointer / OCR_ENV). */
  current: boolean;
  /** THIS process booted with this env. */
  running: boolean;
  sizeBytes: number;
}

export interface EnvironmentsListResponse {
  status: 'ok';
  /** Env name the NEXT boot resolves (lenient — may name a missing dir). */
  current: string;
  /** Env name THIS process is running. */
  running: string;
  environments: AdminEnvironment[];
}

/** env.json metadata as echoed back by create / rename. */
export interface AdminEnvMeta {
  name: string;
  type: AdminEnvType;
  createdAt?: string;
  description?: string;
  importedFrom?: { name: string; appVersion: string };
}

/** POST .../switch — the three legal success-path shapes (failures throw). */
export type EnvSwitchResult =
  | { status: 'restarting'; env: string; newPort?: number; message?: string }
  | { status: 'ok'; env: string; message?: string }
  | { status: 'failed'; env: string; error: string };

/**
 * Shape of `manifest.json` inside an .orc_env.zip archive, as read client-side.
 * Every field optional: this is UNTRUSTED file input, so the page only reads
 * what it needs for the summary panel and lets the backend do the real
 * validation (format/version/checksums/sanitizing) before anything is written.
 */
export interface EnvArchiveManifest {
  format?: unknown;
  version?: unknown;
  exportedAt?: unknown;
  source?: { name?: unknown; type?: unknown; appVersion?: unknown };
  secrets?: unknown;
  redactedPaths?: unknown;
  checksums?: unknown;
}

/** Client-side mirror of backend ENVELOPE_VERSION (backend/src/config/env-archive.ts). */
export const ENV_ARCHIVE_VERSION = 1;
export const ENV_ARCHIVE_FORMAT = 'ocr-env';
export const ENV_ARCHIVE_SUFFIX = '.orc_env.zip';
/** Mirrors backend IMPORT_BODY_LIMIT_BYTES (fastify bodyLimit on the import route). */
export const ENV_IMPORT_BODY_LIMIT_BYTES = 64 * 1024 * 1024;

/**
 * HTTP-aware error for the admin-environment endpoints. The pages need the
 * status code to pick a localized message (409 taken vs 409 running vs 400
 * default) and the import route's `suggestion` body field; plain Error loses
 * both. Other api.ts methods keep throwing plain Errors.
 */
export class EnvApiError extends Error {
  readonly status: number;
  readonly suggestion?: string;
  /**
   * True when the failure response carried a parsable `{status,error}` JSON
   * body — i.e. the gateway is alive and told us what went wrong. The switch
   * flow uses this to separate "server refused" from "connection dropped
   * because the old process exited".
   */
  readonly hasErrorBody: boolean;

  constructor(message: string, status: number, opts: { suggestion?: string; hasErrorBody?: boolean } = {}) {
    super(message);
    this.name = 'EnvApiError';
    this.status = status;
    this.suggestion = opts.suggestion;
    this.hasErrorBody = opts.hasErrorBody ?? false;
  }
}

/**
 * Read the JSON error body the admin-environments routes emit:
 * `{ status:'error', error, suggestion? }`. `hasErrorBody` records whether the
 * response actually parsed into that contract, so callers can tell "gateway
 * answered" apart from "gateway vanished mid-request".
 */
async function throwEnvFor(res: Response): Promise<never> {
  const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  const hasErrorBody = !!body && (typeof body.error === 'string' || typeof body.status === 'string');
  const detail =
    typeof body?.error === 'string'
      ? body.error
      : typeof body?.message === 'string'
        ? body.message
        : `HTTP ${res.status}`;
  throw new EnvApiError(detail, res.status, {
    suggestion: typeof body?.suggestion === 'string' ? body.suggestion : undefined,
    hasErrorBody,
  });
}

/** Shared POST for the P3 scope-aware trip/reset routes (both 400 with {message}). */
async function postBreakerScope(
  path: string,
  body: Record<string, unknown>,
  opts: { allowNotFound?: boolean } = {}
): Promise<BreakerScopeResponse> {
  const res = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const json: any = await res.json().catch(() => ({}));
  // Scoped reset answers 404 when nothing matched; the console's
  // "no breakers to reset" branch reads `resetCount: 0` from that body.
  if (!res.ok && !(opts.allowNotFound === true && res.status === 404)) {
    throw new Error(json?.message || json?.error || `HTTP ${res.status}`);
  }
  return json;
}

// ---- headroom sidecar lifecycle (backend: compression/headroom-sidecar.ts) ----

export interface HeadroomSidecarStatus {
  url: string;
  running: boolean;
  version: string | null;
  managed: boolean; // a gateway-recorded pid exists and is alive
  pid: number | null;
  error: string | null;
  code: string | null; // machine-readable failure code → i18n key (see TokenSaverPage)
}

export interface HeadroomSidecarOpResult {
  status: string;
  ok: boolean;
  reused?: boolean; // start: already running, nothing spawned
  stopped?: boolean; // stop: actually killed a recorded pid
  pid: number | null;
  version: string | null;
  error: string | null; // English operator/log text — UI shows the localized `code` message
  code: string | null;
}

// ---- mihomo outbound core (backend: egress-proxy/mihomo-sidecar.ts, ADR-0022) ----

export interface MihomoSubscription {
  id: string;
  name: string;
  url: string;
  interval?: number;
  proxy?: string;
  enabled?: boolean;
}
/** Protocols a hand-authored node can speak (backend whitelist, ADR-0022). */
export type MihomoManualNodeType = 'ss' | 'vmess' | 'vless' | 'trojan' | 'hysteria2' | 'http' | 'socks5';

/** One node typed in the console: the manual counterpart of a subscription. */
export interface MihomoManualNode {
  id: string;
  name: string;
  /** Typed rows use the protocol whitelist; a pasted YAML row keeps its own. */
  type: string;
  server: string;
  port: number;
  cipher?: string;
  password?: string;
  uuid?: string;
  alterId?: number;
  vmessCipher?: string;
  network?: 'tcp' | 'ws' | 'grpc' | 'h2';
  tls?: boolean;
  sni?: string;
  flow?: string;
  wsPath?: string;
  wsHost?: string;
  grpcServiceName?: string;
  h2Host?: string;
  h2Path?: string;
  realityPublicKey?: string;
  realityShortId?: string;
  alpn?: string[];
  clientFingerprint?: string;
  udp?: boolean;
  tfo?: boolean;
  ipVersion?: string;
  plugin?: string;
  pluginMode?: string;
  pluginHost?: string;
  pluginPath?: string;
  pluginTls?: boolean;
  obfs?: string;
  obfsPassword?: string;
  up?: string;
  down?: string;
  ports?: string;
  skipCertVerify?: boolean;
  username?: string;
  /** Canonical Clash proxy mapping for a node authored by pasting YAML. */
  yaml?: string;
  /** Form-owned fields projected from `yaml` by GET /mihomo/nodes. */
  fields?: Partial<Omit<MihomoManualNode, 'id' | 'fields'>>;
  /** Mapping keys the form does not model (YAML-only surface). */
  unmodeled?: string[];
}

/** Protocol field table + enum whitelists, served by the backend. */
export interface MihomoNodeCatalog {
  protocols: string[];
  fields: Record<string, string[]>;
  enums: {
    ssCiphers: string[];
    vmessCiphers: string[];
    networks: string[];
    fingerprints: string[];
    ssPlugins: string[];
    obfsModes: string[];
    ipVersions: string[];
    obfsTypes: string[];
  };
}

export interface MihomoStatus {
  status: string;
  installed: boolean;
  binaryPath: string | null;
  running: boolean;
  managed: boolean;
  adopted: boolean;
  /** The live core is held by the privileged supervisor rather than by a child
   *  handle of the gateway. Implied by `managed`. */
  supervised: boolean;
  pid: number | null;
  mode: 'url' | 'mihomo';
  /** The outbound master switch (`proxy.enabled`) — not a core-run signal. */
  enabled: boolean;
  /** Whether the core is SUPPOSED to be running. Independent of `mode`: a core
   *  can run while outbound goes direct, and be stopped while mode says mihomo. */
  autoStart: boolean;
  mixedPort: number;
  controllerPort: number;
  secretConfigured: boolean;
  version: string | null;
  error: string | null;
  code: string | null;
  /** mihomo's own outbound mode, as saved for the next start (default 'rule'). */
  routingMode: MihomoRoutingMode;
  /** What the running core reports right now; null when it is not answering. */
  liveRoutingMode: MihomoRoutingMode | null;
}

/** Rule types the backend whitelist accepts, mirrored here so the editor can
 *  only offer what renders. GEOIP / GEOSITE need the geo databases the proxy
 *  core panel downloads; the backend refuses to save or start without them. */
export type MihomoRuleType =
  | 'DOMAIN' | 'DOMAIN-SUFFIX' | 'DOMAIN-KEYWORD'
  | 'IP-CIDR' | 'IP-CIDR6'
  | 'GEOIP' | 'GEOSITE'
  | 'RULE-SET'
  | 'DST-PORT' | 'SRC-PORT'
  | 'PROCESS-NAME' | 'PROCESS-PATH';

/** `PROXY` is the main group alias; built-ins and custom group names are also valid. */
export type MihomoRuleTarget = string;

/** One operator-authored rule, rendered ahead of the final `MATCH` rule. */
export interface MihomoCustomRule {
  type: MihomoRuleType;
  payload: string;
  target: MihomoRuleTarget;
  /** Provenance label only ("manual", a subscription name, "paste") — never written to the core. */
  source?: string;
}

export interface MihomoRuleImportInput {
  /** 'subscription' reads the URL from config, 'text' parses what was pasted. */
  source: 'subscription' | 'text';
  subscriptionId?: string;
  text?: string;
  /** Off drops rules whose target is neither DIRECT/REJECT nor a known group. */
  mapUnknownTarget?: boolean;
}

export interface MihomoRuleImportResult {
  status: 'ok';
  /** Where the parsed document came from: the core provider cache, the network, or the paste box. */
  source?: 'cache' | 'network' | 'text';
  rules: MihomoCustomRule[];
  /** Why rows were dropped, so the console can report it instead of guessing. */
  skipped: { reason: string; count: number }[];
  total: number;
  mappedToProxy: number;
  /** The source list's own MATCH policy, when it declared one. */
  matchTarget?: MihomoRuleTarget;
}

export interface MihomoCustomRulesResult {
  status: 'ok' | 'error';
  rules?: MihomoCustomRule[];
  matchTarget?: MihomoRuleTarget;
  message?: string;
}

/** One offline-managed rule-set provider (rendered as `type: file`). */
export type MihomoRuleProviderBehavior = 'domain' | 'ipcidr' | 'classical';
export type MihomoRuleProviderFormat = 'mrs' | 'yaml' | 'text';
export interface MihomoRuleProvider {
  id: string;
  name: string;
  behavior: MihomoRuleProviderBehavior;
  format: MihomoRuleProviderFormat;
  url: string;
  enabled?: boolean;
}

/** A configured provider joined with its local file state. */
export interface MihomoRuleProviderFileInfo extends MihomoRuleProvider {
  enabled: boolean;
  file: string;
  exists: boolean;
  size: number;
  updatedAt?: number;
  stale: boolean;
}

export interface MihomoRuleSetReport {
  status?: 'ok' | 'error';
  present: boolean;
  providers: MihomoRuleProviderFileInfo[];
}

export interface MihomoRuleCatalogEntry extends MihomoRuleProvider {
  size?: number;
  featured?: boolean;
}

export interface MihomoRuleCatalogMeta {
  source: 'cache' | 'builtin';
  total: number;
  updatedAt?: number;
  stale: boolean;
  refreshing: boolean;
  error?: string;
}

export interface MihomoRuleCatalogResult {
  status: 'ok' | 'error';
  ok?: boolean;
  catalog: MihomoRuleCatalogEntry[];
  catalogMeta: MihomoRuleCatalogMeta;
  error?: string;
}

export interface MihomoRuleSetContentPage {
  status?: 'ok';
  id: string;
  name: string;
  behavior: MihomoRuleProviderBehavior;
  format: MihomoRuleProviderFormat;
  file: string;
  size: number;
  updatedAt: number;
  total: number;
  filtered: number;
  offset: number;
  limit: number;
  entries: string[];
  truncated: boolean;
}

export interface MihomoRuleProviderSaveResult extends MihomoRuleSetReport {
  status: 'ok';
  provider: MihomoRuleProvider;
  needsSync?: boolean;
}

export interface MihomoRuleProviderDeleteResult extends MihomoRuleSetReport {
  status: 'ok';
  rules?: MihomoCustomRule[];
}

export interface MihomoRuleSetSyncResult extends MihomoRuleSetReport {
  type: 'result';
  status: 'ok' | 'error';
  ok: boolean;
  updatedIds?: string[];
  failures?: Array<{ id: string; code?: string; error?: string }>;
  code?: string;
  error?: string;
  failedId?: string;
}

export interface MihomoRuleProviderSyncInput {
  id?: string;
  route?: MihomoGeoRoute;
  refresh?: boolean;
  restart?: boolean;
  onProgress?: (file: string, downloaded: number, total: number) => void;
  signal?: AbortSignal;
}

/** Direct-bypass presets served by the backend, so the row payloads have one
 *  declaration (the seeded LAN baseline and the opted-in CN rows). */
export interface MihomoRulePresetGroup {
  rules: MihomoCustomRule[];
  matchTarget: MihomoRuleTarget;
  recommendedDnsSplitMode: MihomoDnsSplitMode;
  recommendedDirectCountry: string;
}

export interface MihomoRulePresets {
  status: 'ok';
  defaults: MihomoCustomRule[];
  cn: MihomoCustomRule[];
  blacklist: MihomoRulePresetGroup;
  whitelist: MihomoRulePresetGroup;
  region?: MihomoRulePresetGroup & { country: string };
}

export type MihomoDnsSplitMode = 'off' | 'rules' | 'geo-fallback';

export interface MihomoDnsConfig {
  viaProxy?: boolean;
  nameservers?: string[];
  splitMode?: MihomoDnsSplitMode;
  directNameservers?: string[];
  directCountry?: string;
}

export interface MihomoGeoFileInfo {
  key: 'geoip' | 'geosite';
  file: string;
  exists: boolean;
  size: number;
  /** mtime (epoch ms) of the installed copy; absent while the file does not. */
  updatedAt?: number;
  /** Installed but past the advisory window — show the re-sync hint. */
  stale: boolean;
}

/** Which egress the geo download takes: the machine's own network (OS system
 *  proxy when one is enabled, bypass list honoured) or the proxy core node. */
export type MihomoGeoRoute = 'machine' | 'node';

/** State of the geo databases GEOIP/GEOSITE rules are evaluated against. */
export interface MihomoGeoReport {
  status: 'ok';
  present: boolean;
  files: MihomoGeoFileInfo[];
}

export interface MihomoGeoDownloadResult {
  status: 'ok' | 'error';
  ok: boolean;
  present: boolean;
  files?: MihomoGeoFileInfo[];
  code?: string;
  error?: string;
}

/** mihomo's outbound mode — NOT the gateway's `proxy.mode` (URL vs. core). */
export type MihomoRoutingMode = 'rule' | 'global' | 'direct';

export interface MihomoRoutingModeResult {
  status: 'ok' | 'error';
  routingMode?: MihomoRoutingMode;
  /** True only when the running core accepted the PATCH immediately. */
  live?: boolean;
  warning?: string;
  message?: string;
}

export interface MihomoOpResult {
  status: string;
  ok: boolean;
  action?: string;
  reused?: boolean;
  pid: number | null;
  version: string | null;
  error: string | null;
  code: string | null;
}

export interface MihomoProviderInfo {
  name: string;
  vehicleType?: string;
  updatedAt?: string;
  nodeCount?: number;
}

/** One captured line of the proxy core's own output. `gateway` marks a
 *  lifecycle marker written by the gateway (spawn/exit), not core output. */
export interface MihomoCoreLogLine {
  id: string;
  ts: number;
  stream: 'stdout' | 'stderr' | 'gateway';
  text: string;
}

/** Incremental tail of the core log ring: `reset` = replace the local copy
 *  (cursor evicted/cleared, or first poll); otherwise append `lines`. */
export interface MihomoLogSlice {
  lines: MihomoCoreLogLine[];
  reset: boolean;
}

export type MihomoDnsLogLevel = 'debug' | 'info' | 'warning' | 'error';

/** One DNS resolver/server line parsed from the core's debug output. */
export interface MihomoDnsLogLine {
  id: string;
  ts: number;
  level: MihomoDnsLogLevel;
  text: string;
}

export interface MihomoDnsLogSlice {
  lines: MihomoDnsLogLine[];
  reset: boolean;
  /** Whether the debug-level capture lease is active on the gateway. */
  active: boolean;
  expiresAt: number | null;
}

/** Best-effort geolocation for one resolved address (ipwho.is via the core). */
export interface MihomoDnsAnswerGeo {
  country?: string;
  countryCode?: string;
  region?: string;
  city?: string;
  isp?: string;
  org?: string;
  asn?: number;
}

export interface MihomoDnsAnswer {
  name: string;
  type: string;
  ttl: number;
  data: string;
  geo: MihomoDnsAnswerGeo | null;
}

export interface MihomoDnsQueryResult {
  name: string;
  type: string;
  rcode: number;
  answers: MihomoDnsAnswer[];
}

export type MihomoIpPurityRiskLevel = 'very-clean' | 'clean' | 'neutral' | 'light-risk' | 'medium-risk' | 'high-risk';

export interface MihomoIpPurityAsn {
  number?: number;
  organization?: string;
  isResidential?: boolean;
  type?: string;
  domain?: string;
  cidr?: string;
  prefix?: number;
  range?: string;
}

export interface MihomoIpPurityGeo {
  country?: string;
  countryCode?: string;
  region?: string;
  regionCode?: string;
  city?: string;
  postalCode?: string;
  timeZone?: string;
}

export interface MihomoIpPurityBotRatio {
  bot?: number;
  human?: number;
}

export interface MihomoIpPurityResult {
  ip: string;
  riskScore: number;
  riskLevel: MihomoIpPurityRiskLevel;
  asn?: MihomoIpPurityAsn;
  geo?: MihomoIpPurityGeo;
  traits: { isBroadcast: boolean; isWarp: boolean };
  botRatio?: MihomoIpPurityBotRatio;
  checkedAt: number;
}

export interface InstallMihomoResult {
  status: string;
  ok: boolean;
  path?: string;
  version?: string;
  error?: string;
  code?: string;
  /** Bytes reused from an interrupted transfer instead of refetched. */
  resumedFrom?: number;
  /** True when the downloaded asset matched the publisher's checksum. */
  verified?: boolean;
  /** Companion files extracted beside the binary (Windows `wintun.dll`). */
  extras?: string[];
}

/** One piece installed by the TUN runtime route (core binary or Wintun DLL). */
export interface TunInstallStepResult {
  ok: boolean;
  path?: string;
  version?: string;
  error?: string;
  code?: string;
  resumedFrom?: number;
  verified?: boolean;
  extras?: string[];
  alreadyInstalled?: boolean;
}

export interface InstallTunResult extends LocalInstallResult {
  core?: TunInstallStepResult;
  driver?: TunInstallStepResult;
  /** Availability after the install; elevation can still be required. */
  available?: boolean;
  reason?: string;
}

export interface MihomoProxyGroup {
  name: string;
  type: string;
  now: string;
  all: string[];
}

/** One row of the core's effective rule table — what is actually loaded. */
export interface MihomoRuleRow {
  type: string;
  payload: string;
  proxy: string;
  /** Injected by the gateway's TUN capture layer, not operator-authored. */
  system?: boolean;
}

export type MihomoRuleProbeOutcome = 'connected' | 'rejected' | 'timeout' | 'unreachable';

export interface MihomoRuleProbeMatchedRule {
  index: number;
  operatorIndex: number | null;
  type: string;
  payload: string;
  proxy: string;
  system: boolean;
}

export interface MihomoRuleProbeResult {
  input: string;
  host: string;
  port: number;
  routingMode: MihomoRoutingMode | null;
  outcome: MihomoRuleProbeOutcome;
  reachable: boolean;
  ms?: number;
  error?: string;
  rule: string;
  rulePayload: string;
  chains: string[];
  destinationIP?: string;
  matchedRule: MihomoRuleProbeMatchedRule | null;
  verdictSource: 'connections' | 'logs' | 'none';
}

/** One live connection in the core's `/connections` snapshot. */
export interface MihomoConnectionInfo {
  id: string;
  host: string;
  network: string;
  type: string;
  sourceIP: string;
  sourcePort: string;
  destinationIP: string;
  destinationPort: string;
  upload: number;
  download: number;
  start: string;
  chains: string[];
  rule: string;
  rulePayload: string;
  processPath: string;
}

/** Polled dashboard snapshot: cumulative counters since the core started plus
 *  the active connections. Rates are derived from consecutive snapshots. */
export interface MihomoDashboardSnapshot {
  status?: string;
  downloadTotal: number;
  uploadTotal: number;
  memory: number | null;
  connections: MihomoConnectionInfo[];
  at?: number;
}

/** How the running group picks a node: only `select` lets the console choose. */
export type MihomoGroupType = 'select' | 'url-test' | 'fallback' | 'load-balance';

/** Strategy for `load-balance` proxy groups. */
export type MihomoLoadBalanceStrategy = 'consistent-hashing' | 'round-robin';

/** One operator-authored proxy group beyond the main group. */
export interface MihomoProxyGroupConfig {
  name: string;
  type: MihomoGroupType;
  /** Load-balancing strategy (used only when `type === 'load-balance'`). */
  strategy?: MihomoLoadBalanceStrategy;
  /** Manual-node names, nested custom group names (DAG), plus `DIRECT`, `REJECT`,
   *  and symbolic `PROXY` for `select` groups. */
  proxies?: string[];
  /** Whole-subscription provider ids included in this group. */
  use?: string[];
  /** Optional Go/mihomo regex filter applied to whole-subscription `use`. */
  filter?: string;
  /** Optional Go/mihomo exclude-filter regex applied to whole-subscription `use`. */
  excludeFilter?: string;
  /** Individual subscription node names picked into this group, keyed by
   *  subscription id. Rendered as provider `use` plus an exact-name `filter`. */
  subscriptionNodes?: Record<string, string[]>;
}

/** One provider node read from a subscription's cached document. */
export interface MihomoSubscriptionNode {
  name: string;
  /** Protocol type declared by the subscription document, when present. */
  type?: string;
}

/** One subscription's cached node catalogue row. */
export interface MihomoSubscriptionNodes {
  id: string;
  name: string;
  enabled: boolean;
  nodes: MihomoSubscriptionNode[];
}

export interface MihomoProxyNode {
  name: string;
  type: string;
  delay: number | null;
  selected: boolean;
  /** Manual-node id when this row is hand-authored; null for subscription/built-in/group rows. */
  manualId: string | null;
  /** One origin per row: filter key and label source. */
  source: MihomoNodeSource;
  /** Live active member name when this row is a nested proxy group. */
  now?: string | null;
}

/** Where one node row came from: the subscription that contributed it, the
 *  operator's manual list, a nested proxy group, or mihomo itself (DIRECT/REJECT/PASS). */
export interface MihomoNodeSource {
  kind: 'subscription' | 'manual' | 'group' | 'builtin';
  /** Subscription id for `subscription`; the manual node id for `manual`. */
  id: string | null;
}

/** Harness domain wire types (ADR-0015) — names mirror the backend contract 1:1. */
export interface HarnessCopyView {
  scope: 'global' | 'project';
  host: string;
  rootId: string;
  /**
   * Package-manager-owned copy (today: the `pi` subprocess install, which materializes into the
   * runtime's own store). `path` is then an OPAQUE IDENTITY TOKEN, NOT a filesystem path — display
   * it as an id, never as a location to open.
   */
  external?: boolean;
  path: string;
  /** Per-profile runtime store (DSH): the profile this copy belongs to. */
  profile?: string;
  /** Set on project-scope copies — the only project attribution for an external token copy. */
  projectRoot?: string;
  state: 'clean' | 'dirty' | 'missing' | 'foreign' | 'untracked';
  placement: 'materialized' | 'verified' | 'unverified';
  contentHash?: string;
  /**
   * Skill copies only: every host that reads this directory, owner first. `host` is ownership (one
   * owner per directory — install/claims/removal); this is readership (the shared `.agents/skills`
   * tree is read by up to fifteen runtimes), which is what the skills page's harness rail selects by.
   */
  readers?: string[];
}

/** `artifact.harness` is set for `kind: 'plugin'` — the runtime whose plugin API the code targets
 *  is part of the artifact's identity (one package in two runtimes is two artifacts). */
export interface HarnessArtifactView {
  id: string;
  canonicalKey: string;
  kind: 'skill' | 'mcp' | 'plugin';
  harness?: string;
  name: string;
  description: string | null;
  /** Source that produced this artifact; null for a purely local directory. */
  sourceId: string | null;
  /** Surfaces it was listed on at install time, writer source first (`['npm','pi-dev']` when the
   *  package was browsed in the Pi catalog but installed through npm). */
  listedOn: string[];
  trust: 'official' | 'aggregator' | 'community' | 'manual';
  audit: { status: 'pass' | 'warn' | 'fail'; summary: string } | null;
  copies: HarnessCopyView[];
  rollup: 'clean' | 'partial' | 'dirty' | 'missing' | 'shadowed';
}

export interface HarnessDiscoveredArtifact {
  /** Which kind the row belongs to — one discovery channel serves every kind. */
  kind: 'skill' | 'mcp' | 'plugin';
  /** Set iff `kind === 'plugin'`: the runtime whose own store the row was read from. */
  harness?: string;
  name: string;
  description: string | null;
  copies: HarnessCopyView[];
  hosts: string[];
  /** Provenance of an plugin row: the runtime's own record it came from. */
  origin?: 'runtime-store' | 'config-array' | 'local-file';
  /** File/dir the row was read from — a tooltip, never a location we own. */
  observedFrom?: string;
  /** Version the runtime's store records for it, when a lock file answers. */
  version?: string;
  canonicalKey?: string;
  /** DSH only: `false` = installed dependency not selected in `dsh.profile.bundles`. */
  enabled?: boolean;
  /**
   * The inverse of the runtime's own install record — computed by the backend from the shape the
   * scan read (`trash-path` for a real file, `drop-entry` for one string in `plugin[]`/`packages[]`,
   * `drop-server` for one member of an `mcp` object). Absent only when the shape is unknowable, and
   * then the row cannot be removed from the console.
   */
  removal?:
  | { op: 'trash-path'; path: string }
  | { op: 'drop-entry'; file: string; container: string; entry: string }
  | { op: 'drop-server'; file: string; container: string; entry: string }
  | { op: 'cli-remove'; host: string; entry: string }
  | { op: 'plugin-remove'; host: string; entry: string; profile?: string };
}

export interface HarnessInventoryResponse {
  status: string;
  envName: string;
  envRoot: string;
  hostsScanned: number;
  artifacts: HarnessArtifactView[];
  discovered: HarnessDiscoveredArtifact[];
  discoveredCopies: number;
  paths: { manifest: string; claims: string };
}

/** Live server state as the runtime reports it (backend `McpRuntimeStatus`). Distinct from
 *  `HarnessCopyView.state`: that answers "is our config member intact", this answers "did the
 *  runtime connect". A missing host/name is UNKNOWN, never a failure claim. */
export type McpRuntimeStatus = 'connected' | 'pending' | 'disabled' | 'needs_auth' | 'failed';

export interface McpRuntimeServer {
  name: string;
  status: McpRuntimeStatus;
  /** The runtime's own failure text (`failed` / `needs_auth`). */
  error?: string;
}

export interface McpRuntimeHostView {
  host: string;
  reachable: boolean;
  /** Why the runtime could not answer; present only when `reachable` is false. */
  message?: string;
  servers: McpRuntimeServer[];
}

export interface McpRuntimeReport {
  status: string;
  probedAt: number;
  hosts: McpRuntimeHostView[];
}

/** One row of a probed git-marketplace snapshot — a SKILL.md directory the source can install. */
export interface HarnessMarketplaceRow {
  dir: string;
  name: string;
  title: string;
  description: string | null;
}




/** One row of the per-harness plugin catalog (ADR-0015 §D10). Plugin kind ONLY. */
export interface HarnessCatalogRow {
  key: string;
  name: string;
  summary: string | null;
  stars: number | null;
  updatedAt: number | null;
  sourceId: string;
  hosts: string[];
  repo: string | null;
  /** Marketplace name the source's manifest declares (`postman`); git-backed installs need it. */
  marketplace: string | null;
}

/** One federated source's answer, in the source's own native order (never co-ordered). */
export interface HarnessCatalogSection {
  sourceId: string;
  label: string;
  rows: HarnessCatalogRow[];
  total?: number;
  totalExact?: boolean;
  note?: string;
}

export interface HarnessCatalogSource {
  id: string;
  catalog?: string;
  label: string;
  tier: 'index' | 'federated';
  sorts: string[];
  counts: boolean;
}

/** One operator plugin entry (the shared store's config row, mirrored by GET sources). */
export interface HarnessMarketplaceEntry {
  slug: string;
  catalog?: string;
  /** GitHub `owner/repo`, an npm package / `@scope/*`, or one PyPI project name. */
  repo: string;
  type?: 'github' | 'npm' | 'pypi';
  enabled: boolean;
  addedAt?: number;
  rescan: { enabled: boolean; intervalMs: number };
  /** The harness whose add form registered this entry; support is detected, not pinned. */
  harness?: string | null;
  /** Repo-relative layer the probe scanned; null = every served harness's form was detected. */
  extensionDir?: string | null;
  /** Harnesses the repository's own forms declare (detected at probe time). */
  hosts?: string[];
  /** Marketplace name the manifest declares, when the snapshot read one. */
  marketplace?: string | null;
  /** Kinds the source's snapshot actually carries — the dialog filters by the open tab's kind. */
  kinds: ('skill' | 'plugin' | 'mcp')[];
}

/** A summarized probe from the snapshot history (§D9) — never a raw dump. */
export interface HarnessSourceSnapshot {
  probedAt: number;
  sha: string;
  stars: number | null;
  rows: number;
  added: string[] | null;
  removed: string[] | null;
}

export interface HarnessSourceView {
  id: string;
  catalog?: string;
  label: string;
  kinds: ('skill' | 'mcp' | 'plugin')[];
  trust: string;
  auth: string;
  enabled: boolean;
  /** True when the source has a browse adapter (the market tab can show results for it). */
  browsable?: boolean;
  /**
   * Harnesses the source serves, when its artifacts are runtime-bound. An plugin source lists its
   * one runtime (its packages are written against that plugin API); a source without `hosts` serves
   * every capable harness and lets the operator name one at install time.
   */
  hosts?: string[];
  /**
   * Orderings the source OFFICIALLY offers (best default first). Absent = the catalog's own order is
   * the only one; the console then renders a single disabled entry instead of inventing alternatives.
   */
  sorts?: string[];
  unavailableReason?: string;
}

export interface HarnessRootView {
  root: string;
  origin: 'default' | 'env-override' | 'profile';
  precedence: number;
}

/** One marketplace entry, normalized by the backend adapter (never a vendor payload). */
export interface HarnessMarketItem {
  id: string;
  sourceId: string;
  catalog?: string;
  channel?: string;
  categories?: string[];
  /**
   * Portable install handle — the key the install endpoint takes (`github:<owner/repo>` /
   * `npm:<name>` / `clawhub:<owner>/<slug>`). `id` carries the same value; `key` names its role.
   */
  key: string;
  /**
   * Which writer serves this row: a skill copy tree, an plugin package, or an MCP server merged
   * into a host's own config. It is the WRITER's kind, not the page's (an npm package reached from
   * the skills page installs as an plugin).
   */
  installKind: 'skill' | 'mcp' | 'plugin';
  /**
   * MCP rows only: the server key the install merges under, derived backend-side from the package
   * identity with the host grammar's intersection (`@bytebase/dbhub` → `bytebase-dbhub`). `name`
   * stays the package identity the row is browsed by; the sheet's read-only name field shows THIS,
   * because it is what the host config will carry.
   */
  serverName?: string;
  name: string;
  /** `owner/repo` for GitHub rows; absent for sources whose identity is a package name. */
  repo?: string;
  description: string | null;
  /** Public page for the row; `null` for a row whose source publishes none (operator `mp-` skills). */
  url: string | null;
  /** GitHub stars, or `null` when the source publishes no popularity signal (npm, the Pi catalog,
   *  the community registries). `null` is not `0` — the console renders "unknown" for it, and can
   *  resolve a real count on demand for rows that name a repository. */
  stars: number | null;
  /**
   * The source's OWN popularity counters, when that source has a system of its own that is not
   * GitHub stars (today only ClawHub). A separate field on purpose: the star column means "GitHub
   * stars", and the console labels this one with its source instead of relabelling a number.
   */
  registryStats?: {
    stars: number | null;
    downloads: number | null;
    installs: number | null;
  };
  updatedAt: string;
  topics: string[];
  /** The marketplace name the source's manifest declares, for a git-backed plugin row. */
  marketplace?: string | null;
}

/**
 * The long-form half of one market row (`GET /api/admin/harness/detail`).
 *
 * Every field beyond the row is OPTIONAL: it is a patch, not a record. `readFrom` says which
 * upstream actually answered — `none` means the dialog renders the row's own fields only.
 */
export interface HarnessMarketDetail {
  /** Markdown body, capped server-side. `null` when the row publishes none. */
  readme: string | null;
  repo?: string;
  description?: string;
  homepage?: string;
  license?: string;
  latestVersion?: string;
  /** ISO publish date (npm latest) / last push (GitHub). */
  publishedAt?: string;
  updatedAt?: string;
  /** Language the README is actually written in, when the backend could tell: a selected localized
   *  edition, or script detection (zh/ja/ko). Equal to the UI language means NO translation is needed. */
  readmeLang?: Lang;
  /** Repository-relative path of the served README (a localized edition is a real file): relative
   *  links and images resolve against its directory. Absent means the repository root. */
  readmePath?: string;
  language?: string;
  stars?: number;
  topics?: string[];
  /** The source's own counters (ClawHub today) — never folded into `stars`. */
  registryStats?: {
    stars: number | null;
    downloads: number | null;
    installs: number | null;
  };
  readFrom: 'npm' | 'github' | 'clawhub' | 'none';
  /** Why the long-form read produced nothing — the console translates it via `harness.browseError.*`. */
  reason?: string;
  reasonParams?: Record<string, string>;
  /** English fallback and diagnostic; never the runtime's own error text. */
  message?: string;
}

export interface HarnessHostView {
  id: string;
  label: string;
  /** True for the 23 client runtimes in the global metadata table. The Skills rail lists every
   *  client runtime, including read-only metadata-only rows without a skills adapter. */
  clientRuntime?: boolean;
  /** Read-only host row synthesized from runtime metadata (no harness adapter yet). */
  metadataOnly?: boolean;
  /** Popularity order shared with the Clients page (1 = most popular). The rail sorts by it;
   *  `universal` is unranked here and pinned first by id. */
  rank: number;
  /** Present on this machine through any installed program form (cli, desktop, or ide; program
   *  existence only — a config dir or skills tree never counts). The console rail sorts detected
   *  hosts ahead of undetected ones. */
  detected: boolean;
  /** Which program forms were found on this machine. */
  installed: { cli: boolean; desktop: boolean; ide: boolean };
  hasSkills: boolean;
  /** Plugin-capable host: a verified package-manager landing exists for it. */
  hasExt: boolean;
  /** MCP-capable host: a verified server-config landing exists for it (the client's own config file
   *  or container). `hasSkills` says nothing about this — a host can read the shared skills
   *  directory and still have nowhere to write an MCP server. */
  hasMcp: boolean;
  /** Per-kind landing scopes this host's adapter declares (ADR-0015 §D2). A scope absent from a
   *  kind's list must not be offered as an install target for that kind — the writers refuse it. */
  kindScopes: Record<'skill' | 'mcp' | 'plugin', ('global' | 'project')[]>;
  /** Resolved roots per accepted scope; a scope absent from `kindScopes` has no key here. */
  roots: { global: HarnessRootView[] };
  /** Per-profile plugin stores (DSH): selectable install targets. Absent = one implicit landing. */
  profiles?: { name: string; exists: boolean }[];
  /** Host that owns this host's directory per scope — differs from `id` when hosts share a path. */
  owner: { global: string | null };
}

export interface HarnessPlanAction {
  /**
   * The op follows the artifact's LANDING SHAPE, never its provenance:
   *  - `move-to-trash` — a file tree / loose file (reversible through the trash);
   *  - `drop-entry` — one string inside a JSON array (`plugin[]`, pi `packages[]`);
   *  - `drop-server` — one member of a JSON object (a server inside `mcp`);
   *  - `cli-remove` — a CLI-materialized landing: the runtime's own remove verb runs;
   *  - `prune-only` — the copy or member is already gone, only the record is left;
   *  - `prune-record` — package-manager-owned with no declaration file to edit.
   */
  op: 'move-to-trash' | 'prune-only' | 'prune-record' | 'drop-entry' | 'drop-server' | 'cli-remove';
  /** The manifest copy key: a resolved path, or the identity token for an `external` copy. */
  path: string;
  /** The config file a `drop-*` op edits. */
  file?: string;
  /** Container inside `file` (`plugin` / `packages` / `mcp`). */
  container?: string;
  /** The exact member removed: an array element (`drop-entry`) or an object key (`drop-server`). */
  entry?: string;
  host: string;
  artifactId: string | null;
  beforeHash?: string;
  dirty: boolean;
  exists: boolean;
}

/**
 * Gate plan for an install that writes third-party state (plugin gate 3 / MCP gate 2). The page
 * shows `echo` / `file`+`container` verbatim and re-sends the request with `confirm: true`.
 */
export interface HarnessInstallRun {
  command: string;
  args: string[];
  /** The EXACT argv line apply will run — gate 3 shows it verbatim. */
  echo: string;
}

/** A manual MCP launch — the two shapes the writer accepts (ADR-0015 §D6/§D8).
 *
 *  Key NAMES are the default: env / header values are supplied by the runtime. A `envValues` /
 *  `headerValues` entry is the value an operator typed into the registry-driven form — it is written
 *  verbatim into the runtime's own config and never read back. */
export type HarnessMcpLaunch =
  | { command: string; args?: string[]; envKeys?: string[]; envValues?: Record<string, string> }
  | { url: string; transport: 'http' | 'sse'; headerKeys?: string[]; headerValues?: Record<string, string> };

export interface HarnessInstallTarget {
  host: string;
  /** `subprocess` (a command chain), `config` (a merge), `manual` (interactive-only), or
   *  `webapi` (the runtime's own loopback REST install API — a transient vendor server). */
  op: 'subprocess' | 'config' | 'manual' | 'webapi';
  file?: string;
  container?: string;
  /** Structured command for a single-run subprocess target — apply runs THIS. */
  command?: string;
  args?: string[];
  /** The EXACT command apply will run — gate 3 shows it verbatim, never paraphrased. */
  echo?: string;
  /** A native marketplace chain: registration first, install last, run in order. */
  runs?: HarnessInstallRun[];
  /** `webapi` only: the plugin source string POSTed to the runtime's install route. */
  source?: string;
  /** MCP plan only: server keys the merge would add / overwrite in the target container. */
  addedKeys?: string[];
  changedKeys?: string[];
  refused?: string;
  added: boolean;
}

/** One EXISTING MCP server read from a host config (the edit sheet's pre-image).
 *  Stored env/header VALUES never travel — only their key names, plus which keys are already set. */
export interface HarnessMcpEntry {
  host: string;
  name: string;
  file: string;
  container: string;
  launch: HarnessMcpLaunch;
  /** Keys whose stored value is not a bare `{env:KEY}` reference (a literal or `{file:...}`). */
  setKeys: string[];
}

/**
 * The value-format vocabulary an MCP parameter can carry (ADR-0015 §D11). Two provenances, one
 * superset: the registry `server.json` reader emits the four official `Input`/`Argument` formats
 * (`McpRegistryFormat`); the CLI probe adds `dsn` — a connection-string flag it classifies by name
 * (`McpCliFormat`). `McpParamRow.format` (the console render row) is the superset, since a row may
 * come from either source. Declared once here so the four old inline copies cannot drift.
 */
export type McpRegistryFormat = 'string' | 'number' | 'boolean' | 'filepath';
export type McpCliFormat = McpRegistryFormat | 'dsn';

/** One configurable input declared by a registry `server.json` (`Input` in the registry schema). */
export interface HarnessMcpRegistryInput {
  name: string;
  description?: string;
  format: McpRegistryFormat;
  secret: boolean;
  required: boolean;
  default?: string;
  placeholder?: string;
  choices?: string[];
  /** Pinned by the registry — not operator-configurable. */
  value?: string;
}

/** One CLI argument declared by a registry `server.json` (`positional` or `named`). */
export interface HarnessMcpRegistryArgument {
  type: 'positional' | 'named';
  name: string;
  value?: string;
  valueHint?: string;
  default?: string;
  description?: string;
  format: McpRegistryFormat;
  secret: boolean;
  required: boolean;
  choices?: string[];
}

export interface HarnessMcpRegistryPackage {
  registryType: string;
  identifier: string;
  version?: string;
  transport: 'stdio' | 'http' | 'sse';
  url?: string;
  env: HarnessMcpRegistryInput[];
  args: HarnessMcpRegistryArgument[];
  headers: HarnessMcpRegistryInput[];
}

export interface HarnessMcpRegistryCandidate {
  name: string;
  title?: string;
  description?: string;
  version?: string;
  repository?: string;
  packages: HarnessMcpRegistryPackage[];
}

/** One CLI flag read from a published npm package (its bundled parser, not the registry). */
export interface HarnessMcpCliOption {
  /** Without dashes; the form adds `--` on write. */
  name: string;
  valueHint?: string;
  choices?: string[];
  format?: McpCliFormat;
  secret?: boolean;
  /** Environment variable the package falls back to when the flag is absent. */
  env?: string;
  /** The parser refuses to start without it. */
  required?: boolean;
}

export interface HarnessMcpCliProbe {
  status: string;
  package: string;
  version: string;
  bin?: string;
  options: HarnessMcpCliOption[];
  files: number;
}

export type McpInspectTarget =
  | {
      mode: 'host';
      host: string;
      scope: 'global' | 'project';
      name: string;
      projectId?: string;
      projectRoot?: string;
    }
  | {
      mode: 'custom';
      transport: 'stdio';
      command: string;
      args?: string[];
      env?: Record<string, string>;
      cwd?: string;
    }
  | {
      mode: 'custom';
      transport: 'auto' | 'streamable-http' | 'sse';
      url: string;
      headers?: Record<string, string>;
    };

export interface McpToolInfo {
  name: string;
  title?: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  annotations?: Record<string, unknown>;
}

export interface McpResourceInfo {
  uri: string;
  name: string;
  title?: string;
  description?: string;
  mimeType?: string;
}

export interface McpResourceTemplateInfo {
  uriTemplate: string;
  name: string;
  title?: string;
  description?: string;
  mimeType?: string;
}

export interface McpPromptInfo {
  name: string;
  title?: string;
  description?: string;
  arguments?: Array<{
    name: string;
    description?: string;
    required?: boolean;
  }>;
}

export interface McpInspectSnapshot {
  status: string;
  sessionId: string;
  transport: 'stdio' | 'streamable-http' | 'sse';
  serverInfo: {
    name: string;
    version: string;
    title?: string;
  } | null;
  instructions?: string;
  capabilities: Record<string, unknown>;
  tools: McpToolInfo[];
  resources: McpResourceInfo[];
  resourceTemplates: McpResourceTemplateInfo[];
  prompts: McpPromptInfo[];
  stderr: string[];
  connectedAt: number;
  durationMs: number;
}

export interface McpCallToolResponse {
  status: string;
  sessionId: string;
  toolName: string;
  isError: boolean;
  content: unknown[];
  structuredContent?: Record<string, unknown>;
  durationMs: number;
  stderr: string[];
}

export interface McpReadResourceResponse {
  status: string;
  sessionId: string;
  uri: string;
  contents: unknown[];
  durationMs: number;
  stderr: string[];
}

export interface McpGetPromptResponse {
  status: string;
  sessionId: string;
  promptName: string;
  description?: string;
  messages: unknown[];
  durationMs: number;
  stderr: string[];
}

export interface HarnessRemovePlan {
  planId: string;
  action: 'remove';
  artifactIds: string[];
  actions: HarnessPlanAction[];
  /**
   * Copies whose `path` is an identity token, not a location. Only their manifest record can be
   * pruned — the package stays in the runtime's own store (its own package manager owns it).
   */
  external: { path: string; host: string }[];
  blocked: { path: string; code: string; message: string }[];
  warnings: { code: string; message: string; path: string }[];
  createdAt: number;
}
/** Mirrors the backend `SourceReason` (ADR-0015 §D11): the console renders its localized copy
 *  from the reason + params, so a new backend reason must be added here in the same pass. */
export type SourceReason =
  | 'registered'
  | 'registered_scoped'
  | 'already_configured'
  | 'slug_taken'
  | 'no_form'
  | 'not_a_repo'
  | 'invalid_layer'
  | 'invalid_source'
  | 'no_skill'
  | 'probe_failed'
  | 'unsupported_here';

/** A refused source registration that still carries the machine-readable cause: the drawer
 *  translates `reason`/`params` and only falls back to the English `message`. */
export class SourceOutcomeError extends Error {
  readonly reason?: SourceReason;
  readonly params?: Record<string, string>;

  constructor(message: string, reason?: SourceReason, params?: Record<string, string>) {
    super(message);
    this.name = 'SourceOutcomeError';
    this.reason = reason;
    this.params = params;
  }
}

/**
 * Console-side deadline for metadata reads whose backend call can block on a
 * third party (the Hub). A `fetch` to the gateway has no built-in timeout, so
 * without this a stalled upstream read holds the caller's spinner forever.
 * `DOMException`/`TimeoutError` is normalised into a message the toast and the
 * row error can render as-is.
 */
const MARKET_READ_TIMEOUT_MS = 20_000;

/** A Hub metadata read the gateway stopped on a long rate-limit cooldown.
 *  `retryAfterMs` is the remaining pause the backend measured; the console
 *  renders it as a countdown and keeps retry disabled until it expires. */
export class MarketRateLimitError extends Error {
  readonly code = 'rate_limited' as const;
  readonly retryAfterMs: number;

  constructor(message: string, retryAfterMs: number) {
    super(message);
    this.name = 'MarketRateLimitError';
    this.retryAfterMs = Number.isFinite(retryAfterMs) ? Math.max(0, Math.round(retryAfterMs)) : 0;
  }
}

function hfReadError(body: unknown, status: number): Error {
  const row = body !== null && typeof body === 'object'
    ? body as { message?: unknown; code?: unknown; retryAfterMs?: unknown }
    : null;
  const message = typeof row?.message === 'string' && row.message ? row.message : `HTTP ${status}`;
  if (row?.code === 'rate_limited') {
    return new MarketRateLimitError(message, typeof row.retryAfterMs === 'number' ? row.retryAfterMs : 0);
  }
  return new Error(message);
}

async function fetchWithDeadline(url: string, label: string, timeoutMs = MARKET_READ_TIMEOUT_MS, signal?: AbortSignal): Promise<Response> {
  const deadline = AbortSignal.timeout(timeoutMs);
  try {
    return await fetch(url, { cache: 'no-store', signal: signal ? AbortSignal.any([signal, deadline]) : deadline });
  } catch (err) {
    if (err instanceof DOMException && err.name === 'TimeoutError') {
      throw new Error(`${label} timed out after ${Math.round(timeoutMs / 1000)} s`);
    }
    throw err;
  }
}

/**
 * Read an NDJSON response body, handing each non-empty line to `onLine`.
 *
 * Two console surfaces stream this shape (capture replay and README translation progress): the
 * framing lives here so the decoder, the buffer and the partial-line rule cannot drift apart.
 */
async function readNdjsonLines(res: Response, onLine: (line: string) => void): Promise<void> {
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let buf = '';
  for (; ;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let nl: number;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) onLine(line);
    }
  }
}

/** Shared result-draining for the model download NDJSON streams. */
async function readModelDownloadStream(
  res: Response,
  onEvent?: (event: LocalInstallProgress) => void,
): Promise<LocalModelDownloadResult> {
  const contentType = res.headers.get('content-type') || '';
  if (!contentType.includes('ndjson')) {
    const body = await res.json().catch(() => null);
    return (body ?? { status: 'error', error: `HTTP ${res.status}` }) as LocalModelDownloadResult;
  }
  let out: LocalModelDownloadResult | null = null;
  await readNdjsonLines(res, (line) => {
    let evt: Record<string, unknown>;
    try {
      evt = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }
    if (evt.type === 'result') {
      out = evt as unknown as LocalModelDownloadResult;
    } else {
      onEvent?.(evt as unknown as LocalInstallProgress);
    }
  });
  if (!out) return { status: 'error', error: `download stream ended without a result (HTTP ${res.status})` };
  return out;
}

/** Shared result-draining for the engine/asset install NDJSON streams. */
async function readInstallStream<T extends LocalInstallResult = LocalInstallResult>(
  res: Response,
  onEvent?: (event: LocalInstallProgress) => void,
): Promise<T> {
  const contentType = res.headers.get('content-type') || '';
  if (!contentType.includes('ndjson')) {
    const body = await res.json().catch(() => null);
    return (body ?? { status: 'error', ok: false, error: `HTTP ${res.status}` }) as T;
  }
  let out: T | null = null;
  await readNdjsonLines(res, (line) => {
    let evt: Record<string, unknown>;
    try {
      evt = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }
    if (evt.type === 'result') {
      out = evt as unknown as T;
    } else {
      onEvent?.(evt as unknown as LocalInstallProgress);
    }
  });
  if (!out) return { status: 'error', ok: false, error: `install stream ended without a result (HTTP ${res.status})` } as T;
  return out;
}

/** Mirrors backend `UpdateCheckSnapshot` (backend/src/update/check.ts) plus the
 *  route envelope. Display-only: `checking` means the gateway's background
 *  GitHub call is still in flight. */
export interface UpdateCheckResponse {
  status: 'ok';
  currentVersion: string;
  latestVersion: string | null;
  updateAvailable: boolean;
  releaseUrl: string;
  releaseName?: string;
  publishedAt?: string;
  checkedAt?: string;
  checking: boolean;
  error?: string;
}

/** ---- Local inference engines (Local Models console) ------------------- */

/** The registry is the single source of truth (ADR-0045): a plugin registers
 *  its own id at load, so the console mirrors no list. */
export type LocalEngineId = string;

/** Mirrors backend `EngineText` (`engine-runtime.ts`): an i18n KEY (core
 *  engines — the console dictionary translates it) or a locale MAP (plugin
 *  engines — the package carries its own copy, ADR-0049). */
export type LocalEngineText = string | Record<string, string>;

/** One operator profile input, as the engine declares it (ADR-0045). */
export interface LocalEngineProfileField {
  /** Dotted path into the profile (`vision.exe`). */
  key: string;
  /** Label: i18n KEY or locale MAP (ADR-0049). */
  label: LocalEngineText;
  /** Hint line: i18n KEY or locale MAP. */
  hint?: LocalEngineText;
  /** The wire shape this input edits: text/number scalars, an enum, a toggle
   *  or an argv list (`string[]`, whitespace-separated in the form). */
  kind: 'text' | 'number' | 'select' | 'boolean' | 'list';
  /** Choices for `kind: 'select'` (labels are literal — flag values — unless
   *  `labelKey` names an i18n key, which wins). */
  options?: Array<{ value: string; label: string; labelKey?: LocalEngineText; needsModel?: boolean }>;
  /** A select that also accepts a typed value (a path override): the console
   *  appends a "custom…" entry that swaps the dropdown for the text input. */
  customizable?: boolean;
  /** Literal ghost text (a number, a path example). Not translated. */
  placeholder?: string;
  /** i18n key (core) or locale map (plugin) of the ghost text. Wins over
   *  `placeholder`. */
  placeholderKey?: LocalEngineText;
  mono?: boolean;
  /** A filesystem path the console can offer a picker for. */
  picker?: 'directory' | 'file';
  /** The model-file role this file field reads (`ple`, `projector`, …). */
  pickerRole?: string;
  /** The run page renders this field, so the profile drawer hides its copy. */
  runPageOwned?: boolean;
  /** This select's engine ALSO takes an operator-picked drafter file (`-md`,
   *  `--draft-model`): the console appends a "custom…" row after the scanned
   *  candidates and stores the picked path in the profile's `draftModel`. */
  draftFile?: boolean;
  /** The resolved value follows another setting: shown as a ghost placeholder,
   *  pinned only when the operator actually edits it. */
  derived?: boolean;
  required?: boolean;
  min?: number;
  max?: number;
  step?: number;
  /** The value an unset field starts from (the launch's default). */
  defaultValue?: string | number | boolean;
}

export interface LocalEngineProfileGroup {
  id: string;
  /** Section title: i18n KEY or locale MAP (ADR-0049). */
  label: LocalEngineText;
  fields: LocalEngineProfileField[];
}

/** The serialisable half of an engine's runtime. */
export interface LocalEngineRuntimeInfo {
  /** `engine` = the engine owns ctx/placement (the console prints a declared
   *  summary); `gateway` = the layer planner computes it. */
  placement: 'gateway' | 'engine';
  /** Which shared run controls this engine's binary actually takes. `spec`
   *  is the draft control: the choices are that engine's profile select. */
  /** `resources`: the console's leave-room/full-performance switch reaches this
   *  engine's launch input as real numbers (an engine-owned placement normally
   *  hides the switch; one that maps it keeps it visible). */
  accepts: { ngl: boolean; kv: boolean; spec: boolean; vision: boolean; resources?: boolean };
  /** Whether the shared context ladder reaches this launch (derived by the
   *  gateway: a gateway placement plans ctx, an engine-owned one only when it
   *  maps the request through `resolveCtx`). Absent on an older gateway. */
  ctxInput?: boolean;
  /** Operator profile inputs; null = this engine needs none. */
  profile: { intro: LocalEngineText; groups: LocalEngineProfileGroup[] } | null;
  /** Installation-level setup inputs (ADR-0045 §10); absent = nothing to set up. */
  setup?: { intro: LocalEngineText; fields: LocalEngineProfileField[] };
  /** This engine ships its own model catalog; the console offers a catalog tab
   *  fed by `/engines/:id/catalog`. Absent = it does not. */
  catalog?: boolean;
  /** This engine runs on an optional drafter the gateway can fetch (the
   *  engine card's drafter row). Absent = it does not. */
  drafter?: boolean;
  /** This engine declares Hub-compat vocabulary, so the marketplace's engine
   *  filter can ask it what a repo proves before download. Absent = it serves
   *  files without declaring what it serves (llama.cpp accepts any GGUF). */
  hubCompat?: boolean;
}

/** One file of an engine-catalog model, exactly as the engine pins it. */
export interface LocalEngineCatalogFile {
  path: string;
  size: number;
  sha256: string;
  /** What this file IS to the engine (`pack` / `dense` / `ple` / `embd`). */
  role?: string;
}

/** A tokenizer a catalog row pins in ANOTHER repository (the base model's
 *  unpacked snapshot); installed beside the anchor file. */
export interface LocalEngineCatalogTokenizer {
  repo: string;
  revision?: string;
  path: string;
  size: number;
  sha256: string;
}

/** One model an engine's own catalog offers (the engine's own catalog source). */
export interface LocalEngineCatalogModel {
  id: string;
  about: string;
  repo: string;
  revision?: string;
  files: LocalEngineCatalogFile[];
  /** The file the registry row anchors at — resolved by the catalog reader, so
   *  the install route and this console show the same transfer. */
  anchor?: string;
  mmproj?: LocalEngineCatalogFile;
  /** The tokenizer the layout reads beside the anchor, when the weights repo
   *  does not ship it. */
  tokenizer?: LocalEngineCatalogTokenizer;
  downloadBytes: number;
  /** System RAM the ENGINE plans for, GB. */
  ramGb?: number;
  /** The ENGINE's own rough decode estimate for this catalog entry, tokens/s.
   *  Absent = the engine publishes no pre-download estimate; the console shows
   *  an em dash instead of borrowing another engine's model. */
  estTokPerSec?: number;
  minEngine?: string;
  /** Machine capabilities this size needs (`nvidia`), declared by the engine's
   *  catalog and resolved by the gateway against this host. */
  requires?: string[];
  /** `false` = a Hub-scan row the vendor's curated catalog does not declare.
   *  Curated rows omit it; the console uses it to separate the two naming
   *  systems inside one repository's size list. */
  vendor?: boolean;
  /** Hub repository creation time (ISO 8601), when the engine ships it.
   *  Display-only sort key for the model cards; not a weight release date. */
  createdAt?: string;
}

/** Why one catalog entry cannot be installed on this machine. `code` is the
 *  gateway's vocabulary (open: an engine may mint one), `param` answers the two
 *  codes that name no installable part, and `part` names the one that does. */
export type LocalCatalogGate = {
  code: string;
  param?: string;
  /** The installation part the engines page lists — the console links to
   *  `part.asset` for any code, known or not. */
  /** `label` is the part row's i18n key (the engine's own noun); absent = show
   *  `name`. Two engines can declare a `front-end` part and name it differently. */
  part?: { asset: string; name: string; label?: string | Record<string, string> };
};

/** `familyId → modelId → gate`; only entries with something to SAY appear — a
 *  missing part, a stale engine, or a machine fact. Only the machine codes
 *  refuse the download; the rest are notes beside an offered one. */
export type LocalCatalogGates = Record<string, Record<string, LocalCatalogGate>>;

/**
 * How a family's weights become a launch — the engine's own declaration, one
 * variant per mechanism it implements. The console renders the run attributes
 * from this and never guesses which families "can" be installed: `gguf-inplace`
 * downloads the GGUF the engine reads directly, `ready-pack` downloads the
 * engine-format files into their declared roles, `shape-pack` downloads a
 * pack that needs the matching shape component, and `checkpoint` downloads a
 * Hugging Face checkpoint directory the engine's build job converts.
 */
export type LocalEngineCatalogLayout =
  | { kind: 'gguf-inplace'; arch?: string; mtp?: number }
  | { kind: 'ready-pack'; roles: string[] }
  | { kind: 'shape-pack'; roles: string[]; component: string }
  | { kind: 'checkpoint' };

/**
 * What a catalog family is FOR, in the console's use-case vocabulary. `vision`
 * is never declared here (backend `EngineCatalogTag`): it is derived from the
 * family's artefacts, so a badge cannot outrun what the downloads carry.
 */
export type LocalEngineCatalogTag = 'chat' | 'code' | 'reasoning';

/** One family of an engine catalog. */
export interface LocalEngineCatalogFamily {
  id: string;
  title: string;
  by: string;
  about: string;
  license?: string;
  /** Use-case tags the table declares for the whole family. */
  tags?: LocalEngineCatalogTag[];
  /** Declared install + launch mechanism for this family. */
  layout: LocalEngineCatalogLayout;
  models: LocalEngineCatalogModel[];
}

export interface LocalEngineCatalog {
  version?: string;
  families: LocalEngineCatalogFamily[];
}

/** Provenance and freshness of the served engine catalog (ADR-0056:
 *  stale-while-revalidate). `source: 'seed'` = the committed table inside the
 *  package, never revalidated yet; `source: 'snapshot'` = the last verified
 *  revalidation. `stale` = the store may start a background pass on the next
 *  read; `lastError` states why the newest pass failed while the previous
 *  table keeps serving. */
export interface LocalEngineCatalogMeta {
  source: 'seed' | 'snapshot';
  generatedAt: number | null;
  stale: boolean;
  refreshing: boolean;
  lastError: string | null;
}

/** One build target of an engine catalog row (backend/src/local/engines.ts). */
export interface LocalEngineTarget {
  id: string;
  backend: string;
  label: string;
  requires: string[];
  /** One-line fact about THIS target (backend `EngineTarget.note`): i18n KEY
   *  or locale MAP (ADR-0049). Shown as the chip's tooltip when no dependency
   *  gate applies. Optional. */
  note?: string | Record<string, string>;
  /** Approximate download size in bytes, 0 when unknown (console display only). */
  approxBytes: number;
}

/** The persisted install record for one engine, absent when not installed. */
export interface LocalEngineInstall {
  engine: LocalEngineId;
  version: string;
  target: string;
  installDir: string;
  binaries: string[];
  installedAt: number;
  /** Set on a row the engine declares itself (a per-geometry shape component)
   *  rather than on an install of the engine. */
  component?: string;
  /** Declared companion files this build is missing (read-time stat on the
   *  backend; absent = whole). A missing encoder costs a feature, never a
   *  launch, so this row is the only place it shows. */
  missing?: string[];
}

export interface LocalEngineCatalogRow {
  id: LocalEngineId;
  name: string;
  /** Optional logo URL (`/api/admin/plugins/:id/logo`) or bundled asset path (`engine-logos/…`). */
  logo?: string;
  repo: string;
  /** The per-engine console switch (ADR-0045 §10): false = disabled — the
   *  engine keeps its card but refuses install/build/launch. */
  enabled: boolean;
  description: string;
  /** Engine-declared card text: i18n KEY (core) or locale MAP (plugin,
   *  ADR-0049); the engine supplies its own card text. */
  descriptionKey?: string | Record<string, string>;
  binaryNames: string[];
  targets: LocalEngineTarget[];
  /** Every build target installed for this engine (a CPU fallback beside the
   *  GPU build); the run console offers each as a launch choice. */
  installs: LocalEngineInstall[];
  /** Launch rows the engine provides WITHOUT owning an install record (the
   *  per-geometry shape components, ADR-0045 §7); the run picker offers them
   *  beside `installs`, the engine card's own state does not. */
  launchTargets: LocalEngineInstall[];
  /** Parts of the INSTALLATION the engine manages itself — a front-end runtime
   *  every launch goes through, per-geometry shape engines. Rendered with their
   *  own install/remove actions (ADR-0045 §7). */
  assets: LocalEngineAsset[];
  /** How this engine is launched; null = install-only, never a run target. */
  runtime: LocalEngineRuntimeInfo | null;
}

/** One asset an engine keeps beside its installs (backend `EngineAsset`). */
export interface LocalEngineAsset {
  description?: LocalEngineText;
  /** Opaque id echoed back on install/remove (`front-end`, `shape:<component>`). */
  id: string;
  /** `front-end` = one runtime every launch goes through; `shape` = an engine
   *  compiled for one model geometry, installed beside the general one. */
  kind: 'front-end' | 'shape';
  /** Row title: i18n KEY or locale MAP (ADR-0049). */
  label: LocalEngineText;
  /** Literal name (`serve/server.py`, a component id) — never translated. */
  name: string;
  /** The catalog component whose gate this asset clears (shapes). */
  component?: string;
  /** Absent = not on disk. */
  installed?: {
    version?: string;
    target?: string;
    installDir: string;
    installedAt?: number;
    /** False = an operator-pinned tree; the gateway neither reinstalls nor
     *  deletes it. */
    managed: boolean;
  };
  /** The pinned archive this host can install; absent = nothing to offer. */
  offered?: { version: string; target?: string; bytes?: number };
  /** True = auto-derived from installing the engine itself (e.g. a declaration
   *  written beside its binary); shown as a status detail with NO install or
   *  remove action. Restored by reinstalling the engine. */
  derived?: boolean;
  /** Declared companion files this installation is missing (backend read-time
   *  stat; absent = whole). Shown beside the row, whose reinstall restores them. */
  missing?: string[];
}

export interface LocalEnginesResponse {
  status: 'ok';
  platform: string;
  arch: string;
  /** Staged engine archives under `engines/downloads` (an interrupted install);
   *  the retention sweep reclaims them after a week (ADR-0022). */
  partialBytes: number;
  engines: LocalEngineCatalogRow[];
}

/** Availability of one build target in the engine's current release. */
export interface LocalEngineTargetAvailability {
  available: boolean;
  version?: string;
}

/** The release probe for one engine card (backend/src/local/engines.ts). */
export interface LocalEngineAvailabilityRow {
  kind?: 'release' | 'source';
  id: LocalEngineId;
  tag?: string;
  targets?: Record<string, LocalEngineTargetAvailability>;
  error?: string;
}

export interface LocalEngineAvailabilityResponse {
  status: 'ok';
  checkedAt: number;
  engines: LocalEngineAvailabilityRow[];
}

export interface LocalDepCheck {
  id: string;
  ok: boolean;
  label: string;
  detail: string;
}

export interface LocalDetectReport {
  platform: string;
  arch: string;
  gpus: string[];
  cudaVersion?: string;
  /** Total discrete VRAM in MiB (NVIDIA only), for model-fit hints. */
  vramMb?: number;
  /** Physical system RAM in MiB — the fit a catalog model's RAM figure is
   *  checked against. */
  ramMb: number;
  checks: LocalDepCheck[];
}

export interface LocalDetectResponse {
  status: 'ok';
  report: LocalDetectReport;
  /** Recommended build target per engine id (absent/null = none detected). */
  recommended: Record<string, string | null>;
}

/** NDJSON install stream: stage changes, byte progress per asset, one result. */
export type LocalInstallProgress = {
  stage?: 'resolve' | 'download' | 'extract' | 'finalize';
  asset?: string;
  downloaded?: number;
  total?: number;
  /** Position in a multi-asset install (1-based); absent on progress events. */
  assetIndex?: number;
  assetTotal?: number;
  /** Stage has no byte stream of its own (pip installs): show a live
   *  indeterminate bar instead of the previous asset's finished byte count. */
  indeterminate?: boolean;
};

export interface LocalInstallResult {
  status: 'ok' | 'error';
  ok: boolean;
  code?: string;
  error?: string;
  /** A pre-stream refusal (409 asset-in-use, 404 unknown asset) carries this
   *  instead of `error`; the console shows whichever arrived. */
  message?: string;
  version?: string;
  target?: string;
  resumedFrom?: number;
  installed?: LocalEngineInstall;
}

export interface LocalUninstallResponse {
  status: 'ok' | 'error';
  message?: string;
}

/** ---- HuggingFace marketplace (Local Models console) ------------------- */

/** One model card from the marketplace search. */
export interface LocalHfModelSummary {
  id: string;
  likes: number;
  downloads: number;
  tags: string[];
  pipelineTag?: string;
  lastModified?: string;
  gated?: boolean;
}

export interface LocalHfSearchResponse {
  status: 'ok';
  models: LocalHfModelSummary[];
  /** The hub base the gateway serves the market from (mirror badge). */
  endpoint: string;
  stale?: boolean;
  fetchedAt?: number;
  lastError?: string;
  message?: string;
  /** Present when the Hub rate-limited the search: the request failed fast
   *  with the cooldown the console should count down before retrying. */
  code?: 'rate_limited';
  retryAfterMs?: number;
}

/** Exact Hub metadata for repos the trending snapshot does not carry (the
 *  Recommended tab's pinned picks). `missing` names repos the Hub refused or
 *  no longer serves; their cards keep the curated copy without figures. */
export interface LocalHfModelSummariesResponse {
  status: 'ok';
  models: LocalHfModelSummary[];
  missing?: string[];
}

export type LocalHfRecommendedCat = 'chat' | 'code' | 'vision' | 'reasoning';

/** One card in the Recommended tab's Hub-trending snapshot. `pinned` and the
 *  curated copy are frontend concerns, merged in the market hook. */
export interface LocalHfRecommendedItem {
  repo: string;
  name: string;
  vendor: string;
  cats: LocalHfRecommendedCat[];
  downloads: number;
  likes: number;
  /** Hub trending score — higher is hotter. Absent on older snapshots. */
  trendingScore?: number;
  lastModified?: string;
  gated?: boolean;
}

export interface LocalHfRecommendedMeta {
  fetchedAt: number;
  stale: boolean;
  source: 'live' | 'disk' | 'fallback';
  lastError?: string;
  nextRetryAt?: number;
}

export interface LocalHfRecommendedResponse {
  status: 'ok';
  items: LocalHfRecommendedItem[];
  meta: LocalHfRecommendedMeta;
}

/** One downloadable file in a repo tree (GGUF entries carry quant metadata).
 *  A split-weight model arrives collapsed: the entry is shard 1, `size` is
 *  the whole set, and `parts` lists every shard for the group download. */
export interface LocalHfFileEntry {
  path: string;
  size: number;
  sha256?: string;
  quant?: string;
  paramsB?: number;
  /** >1 when this entry anchors a split-weight group. */
  shardCount?: number;
  /** Every shard of the group (shard 1 first), with per-shard digests. */
  parts?: Array<{ path: string; size: number; sha256?: string }>;
}

/** A drafter/projector/LoRA the repo ships beside the weights. */
export interface LocalHfCompanionEntry extends LocalHfFileEntry {
  role: 'drafter' | 'projector' | 'lora' | 'control';
  /** llama.cpp `--spec-type` value, for a drafter. */
  kind?: string;
}

/** What the download route records for a chosen companion. */
export interface LocalHfCompanionInput {
  repo?: string;
  path: string;
  size?: number;
  sha256?: string;
  role?: 'drafter' | 'projector' | 'lora' | 'control';
  kind?: string;
  /** Every shard of a split companion, primary first. */
  parts?: Array<{ path: string; size?: number; sha256?: string }>;
}

/** Serializable request recipe for a model download, kept in sessionStorage so
 *  Pause/Resume survives a page reload that detached the NDJSON stream. */
export type LocalTransferDescriptor =
  | {
    kind: 'hf-model';
    repo: string;
    filename: string;
    size?: number;
    sha256?: string;
    companions?: LocalHfCompanionInput[];
  }
  | {
    kind: 'hf-group';
    repo: string;
    parts: Array<{ path: string; size?: number; sha256?: string }>;
    companions?: LocalHfCompanionInput[];
  }
  | { kind: 'hf-companions'; repo: string; companions: LocalHfCompanionInput[] }
  | {
    kind: 'catalog-model';
    engineId: string;
    family: string;
    model: string;
    repo: string;
    includeMmproj?: boolean;
    attachments?: string[];
  }
  | { kind: 'engine-install'; engineId: string; target?: string; version?: string }
  | { kind: 'engine-asset'; engineId: string; asset: string };

/** One engine's pre-download Hub-compat verdict (backend `HfEngineCompatTier`). */
export type LocalHfEngineCompatTier = 'native' | 'inplace' | 'verified' | 'possible' | 'unsupported';

export interface LocalHfEngineCompat {
  /** The strongest evidence any loaded engine proved. */
  tier: LocalHfEngineCompatTier;
  /** Per-engine evidence keyed by engine id; an engine that proved nothing is
   *  absent, and an engine with no declared compat vocabulary never appears. */
  engines: Record<string, LocalHfEngineCompatTier>;
}

export interface LocalHfModelFilesResponse {
  status: 'ok';
  repo: string;
  files: LocalHfFileEntry[];
  /** Engine compatibility provable from the tree + config, per engine
   *  (absent = unknown). */
  engineCompat?: LocalHfEngineCompat | null;
  message?: string;
  /** Cooldown metadata on a rate-limited tree read. */
  code?: 'rate_limited';
  retryAfterMs?: number;
  /** Drafters/projectors in the same tree, separate from the weight picker. */
  companions?: LocalHfCompanionEntry[];
}

/** One engine's verdict about one file (ADR-0045): the run console shows a
 *  blocked engine with THIS reason instead of hiding it. */
export interface LocalEngineVerdict {
  serves: boolean;
  /** The file is in this engine's family (badge material). */
  family?: boolean;
  /** Family matched, but the operator profile is missing/partial. */
  needsSetup?: boolean;
  /** The missing launch input is one the engine can build itself (ADR-0045
   *  §9) — the console offers a build action instead of a form. */
  buildable?: boolean;
  /** The model already serves, but the engine can derive something that makes
   *  it better (the MTP draft layer, ~2× decode). Same build action. */
  preparable?: boolean;
  /** Capability tags the engine declares for THIS model (ADR-0045): `vision`
   *  means a projector it can pair with these weights is part of the resolved
   *  launch. Open vocabulary — the console renders a tag it has copy for and
   *  skips the rest. */
  capabilities?: string[];
  /** A refusal an installation part clears. The console translates a code it
   *  knows and renders the generic part sentence for one it does not, then links
   *  to the part's row instead of showing `reason`'s English prose. */
  code?: string;
  /** The part that clears it — the asset id the engines page installs, the
   *  literal name to show when this build has no copy for the code, and the
   *  engine-declared i18n label the console prefers when it names the part. */
  part?: { asset: string; name: string; label?: string | Record<string, string> };
  /** Operator-facing refusal text (English; the fallback for an unknown code). */
  reason?: string;
}

/** One drafter the run page may offer for a model. */
export interface LocalDraftCandidate {
  /** Stable select value (`builtin:...`, `engine:...`, `artifact:<path>`). */
  id: string;
  source: 'builtin' | 'engine' | 'artifact';
  kind: string;
  label?: string;
  labelKey?: string;
  filePath?: string;
  filename?: string;
  size?: number;
  needsFile: boolean;
  auto: boolean;
  available: boolean;
  reasonCode?: string;
  reason?: string;
}

/** One projector file the scan proved this model's engine can read. */
export interface LocalProjectorCandidate {
  /** Stable select value: `projector:<absolute path>`. */
  id: string;
  source: 'model' | 'catalog' | 'scan';
  filePath: string;
  filename: string;
  size?: number;
  /** On disk. A missing catalog pin stays listed so the operator can fetch it. */
  available: boolean;
  reasonCode?: 'missing-file';
}

/** Header facts the backend caches on a model record after its GGUF scan. */
export interface LocalInstalledModelMeta {
  at: number;
  arch?: string;
  name?: string;
  layers?: number;
  maxCtx?: number;
  experts?: number;
  expertsUsed?: number;
  heads?: number;
  kvHeads?: number;
  headDim?: number;
  embedding?: number;
  /** Engines that can serve this file through the runner, per the registry. */
  runnable: string[];
  moe: boolean;
  /** Per-engine verdicts — the console explains blocked engines from here. */
  engines?: Record<string, LocalEngineVerdict>;
}

/** Where an installed row came from (ADR-0043): a gateway Hub download or the
 *  on-disk library/path an import was made from. */
export type LocalModelSource = 'download' | 'huggingface' | 'lmstudio' | 'ollama' | 'path';


/** One extra file an installed model ships with (models-root-relative path). */
export interface LocalInstalledCompanion {
  role: 'drafter' | 'projector' | 'lora' | 'control';
  repo: string;
  path: string;
  kind?: string;
  size?: number;
}
/** The persisted record for one downloaded model file. */
export interface LocalInstalledModel {
  id: string;
  /** The model's name (ADR-0044 §7): the gateway id is `local/<name>`, the
   *  console shows the same token as the row title, and the launched server
   *  answers as it. Assigned automatically at install/import and backfilled at
   *  boot, so a nameless value only survives in a record written before that
   *  backfill ran. */
  name?: string;
  repo: string;
  filename: string;
  /** Provenance stamped when the row was created; absent only on records
   *  written before the field existed (the backend backfills those at boot). */
  source?: LocalModelSource;
  filePath: string;
  size: number;
  quant?: string;
  paramsB?: number;
  resumedFrom?: number;
  downloadedAt: number;
  meta?: LocalInstalledModelMeta;
  /** Drafter/projector files the operator downloaded with the weights. */
  companions?: LocalInstalledCompanion[];
  /** Drafter candidates; `choices`/`files` remain the derived auto view. */
  draftMatch?: {
    at: number;
    /** The scan schema that produced this pairing; rows below the backend's
     *  current version are re-derived on sight. */
    scan?: number;
    candidates?: Record<string, LocalDraftCandidate[]>;
    choices: Record<string, string[]>;
    files: Record<string, string>;
  };
  /** Projectors this model's engines can read, from the same scan. */
  projectorMatch?: {
    at: number;
    candidates: Record<string, LocalProjectorCandidate[]>;
  };
  /** Operator launch profiles, keyed by engine id (ADR-0045). */
  profiles?: Record<string, unknown>;
  /**
   * Host-side last-successful-launch form, keyed by engine id. Distinct from
   * `profiles` (engine-owned shape): the run page seeds ctx / resource mode /
   * ngl / … from this when there is no active run.
   */
  launchDefaults?: Record<string, LocalLaunchDefaults>;
  /** Recent successful launches, newest first, LRU-capped at 100 (display data). */
  launchHistory?: LocalLaunchHistoryEntry[];
  /** Operator enable/disable switch: `false` retires the gateway id but keeps
   *  the file and the registry row. Absent means enabled (rows written before
   *  the flag existed). */
  enabled?: boolean;
}

/** Form slice remembered across visits (mirrors backend `LaunchDefaults`). */
export interface LocalLaunchDefaults {
  ctx: number;
  ngl: number;
  kvCacheQ8: boolean;
  autoRestart: boolean;
  headroom: boolean;
  extraArgs: string[];
}

/** One remembered successful launch (mirrors backend `LaunchHistoryEntry`). */
export interface LocalLaunchHistoryEntry extends LocalLaunchDefaults {
  engine: string;
  target: string;
  at: number;
}

export interface LocalModelsListResponse {
  status: 'ok';
  models: LocalInstalledModel[];
  diskUsageBytes: number;
  /** Share of `diskUsageBytes` an interrupted download staged (`.part`); the
   *  gateway's retention sweep reclaims it after a week (ADR-0022). */
  partialBytes: number;
}

export interface LocalModelDownloadResult {
  status: 'ok' | 'error';
  ok?: boolean;
  code?: string;
  error?: string;
  /** Refusals answered before the stream starts carry their sentence here.
   *  No catalog gate refuses a download any more (2026-12-08: every gate is a
   *  note beside the control; the runtime launch verdict owns compatibility),
   *  so what remains is a genuinely bad request (unknown family/model). */
  message?: string;
  installed?: LocalInstalledModel;
  resumedFrom?: number;
  /** Standalone companion download: one row per file, `skipped` = the bytes
   *  were already on disk and nothing was fetched. */
  files?: Array<{ path: string; size: number; skipped?: boolean }>;
  /** The prepare step the gateway started on its own when the model's launch
   *  input is one the engine derives (a pack, or the in-place tokenizer). A
   *  `refused` start is not a failure of the download: the model stays
   *  `buildable`, so the Pack button is the retry path. */
  prepare?:
    | { status: 'started'; jobId: string }
    | { status: 'refused'; code: string; error: string };
}

/** Result of importing on-disk .gguf files (repo `local-import`). */
export interface LocalImportResponse {
  status: 'ok';
  imported: LocalInstalledModel[];
  skipped: number;
  errors: string[];
}

/** Import dialog source: Path escape hatch, or a known on-disk library. */
export type LocalImportSource = Exclude<LocalModelSource, 'download'>;

/** Known on-disk library id (`path` is an operator pick, never a sync source). */
export type LocalLibraryId = Exclude<LocalImportSource, 'path'>;

/** Soft probe of HF cache / LM Studio / Ollama libraries (discovery only). */
export interface LocalLibrarySource {
  id: LocalLibraryId;
  root?: string;
  present: boolean;
  modelCount: number;
}

/** One source's last background-scan result. */
export interface LocalLibrarySyncResult {
  at: number;
  imported: number;
  skipped: number;
  errors: string[];
}

/** Background library-sync state (process-local; resets on restart). */
export interface LocalLibrarySyncState {
  running: boolean;
  lastRunAt: number | null;
  lastRunMs: number | null;
  sources: Partial<Record<LocalLibraryId, LocalLibrarySyncResult>>;
}

/** Where an effective settings value came from (console setting → env → default). */
export type LocalSettingSource = 'setting' | 'env' | 'default' | 'none';

/** Display-safe view of the neutral GitHub integration token. The clear
 *  token is NEVER returned — only presence, effective source and a masked
 *  hint (`••••` + last 4). */
export interface GithubTokenView {
  status: 'ok';
  githubTokenSet: boolean;
  githubTokenSource: LocalSettingSource;
  githubTokenHint: string;
}

/** The market's egress: direct dial, or through the operator's outbound proxy. */
export type LocalEgress = 'direct' | 'proxy';

/** One operator-added mirror row: the base URL and the ≤10-character chip
 *  label shown before it (built-in presets carry regional badges instead). */
export interface HfMirrorPreset {
  url: string;
  label: string;
}

export interface LocalModelSettingsResponse {
  status: 'ok';
  hfEndpoint: string;
  hfEndpointSource: LocalSettingSource;
  /** The console-stored override, '' when unset (drives the input's initial value). */
  hfEndpointStored: string;
  /** Operator-added mirror rows, rendered as extra rows beside the built-in
   *  presets. Picker rows only — the effective mirror is `hfEndpoint`. */
  hfEndpointPresets: HfMirrorPreset[];
  hfTokenSet: boolean;
  hfTokenSource: LocalSettingSource;
  /** Masked hint (`••••abcd`), '' when no token is in effect. */
  hfTokenHint: string;
  modelsDir: string;
  modelsDirSource: LocalSettingSource;
  defaultModelsDir: string;
  /** Python package index for spawned pip installs (effective + source), and
   *  the console-stored override, '' when unset. */
  pipIndex: string;
  pipIndexSource: LocalSettingSource;
  pipIndexStored: string;
  /** The egress the market's reads and downloads take, and where it came from. */
  egress: LocalEgress;
  egressSource: 'setting' | 'default';
  /** `proxy` picked and a usable endpoint exists. False with `egress: 'proxy'`
   *  means every market read will refuse — show the warning before it fails. */
  proxyEndpointConfigured: boolean;
  /** Engine-level setup values per engine id (ADR-0045 §10). */
  engineSetup: Record<string, Record<string, string>>;
  /** The per-engine console switch (ADR-0045 §10): only DISABLED rows are
   *  stored (`{ enabled: false }`); an absent engine = enabled. */
  engines: Record<string, { enabled?: boolean }>;
  /** The operator's engine preference order (ADR-0045 amendment 2026-12-13):
   *  listed engines lead the catalog (the run picker included) and the default
   *  picks; empty = catalog order alone. */
  engineOrder: string[];
  /** Library auto-sync opt-ins (ADR-0043): only `true` rows are stored. */
  librarySync: Partial<Record<LocalLibraryId, boolean>>;
  /** Parallel range connections per large download (ADR-0059): 1 = sequential,
   *  the default is 6; and where the effective value came from. */
  downloadConnections: number;
  downloadConnectionsSource: 'setting' | 'default';
  /** Per-engine auto-discovered setup values (no stored override consulted) —
   *  the setup form pre-fills these so the operator pins a real path. */
  engineSetupResolved: Record<string, Record<string, string>>;
}

/** DFlash2 drafter fetch started from an engine card. */
export interface DrafterJob {
  status: 'fetching' | 'done' | 'failed';
  startedAt: number;
  finishedAt?: number;
  /** Child pid, so a poll can notice the process died without an exit event. */
  pid?: number;
  step?: string;
  done?: number;
  total?: number;
  error?: string;
  errorCode?: string;
}

export interface DrafterStatus {
  status: 'ok';
  available: boolean;
  present: boolean;
  dir: string;
  job: DrafterJob | null;
}

/** One row of the server-side directory listing. */
export interface FsEntry {
  name: string;
  path: string;
  type: 'dir' | 'file';
  /** Model-file role classified by the gateway (`ple`, `model`, `projector`,
   *  `drafter`, `lora`, `control`, `shard`, …). Absent for dirs/unrecognized. */
  role?: string;
}

/**
 * One quick-jump place in the file picker's sidebar. Opaque product ids —
 * the console only needs `path` + `labelKey`; adding a place is a backend
 * append, never a frontend enum change.
 */
export interface FsPlace {
  id: string;
  path: string;
  labelKey: string;
}

export interface FsListingResponse {
  status: 'ok';
  /** Resolved absolute path of the listed directory ('' = the drive list). */
  path: string;
  parent: string | null;
  /** Gateway-machine home directory — the picker's Home jump. */
  home: string;
  /** Flexible quick-jump directory list (sidebar "Places"). */
  places: FsPlace[];
  entries: FsEntry[];
}

/** ---- Local model runs (the run console) --------------------------------- */

export type LocalRunStatus = 'starting' | 'ready' | 'stopping' | 'stopped' | 'failed';

/** One candidate's measured launch (backend: local/tune.ts `TuneResult`). */
export interface LocalTuneResult {
  ctx: number;
  headroom: boolean;
  /** Mean decode rate over the timed requests. */
  tokPerSec: number;
  tokens: number;
  ms: number;
  /** Sample standard deviation of the timed requests (absent = one request). */
  stddev?: number;
  /** Every timed request's rate, in order. */
  samples?: number[];
  /** The drafter the candidate ran with, when the job searched that axis. */
  drafting?: 'mtp' | 'dflash2' | 'off';
  /** The profile patch this candidate ran with (written only for the winner). */
  patch?: Record<string, unknown>;
  /** Human-facing variation label (e.g. "PLE SSD", "vision CPU"). */
  label?: string;
}

/** "Tune this model" job (backend: local/tune.ts `TuneJob`). */
export interface LocalTuneJob {
  id: string;
  modelId: string;
  engine: string;
  /** The build target the job measures (absent = the engine's default pick). */
  target?: string;
  state: 'running' | 'done' | 'failed' | 'cancelled';
  index: number;
  total: number;
  results: LocalTuneResult[];
  /** The configuration the tune keeps. */
  best?: LocalTuneResult;
  /** The raw fastest reading (differs from `best` when the winner was decided
   *  inside the noise band). */
  fastest?: LocalTuneResult;
  /** Whether the winning CONTEXT and RESOURCE MODE reached a profile a normal
   *  launch reads. `false` = measured only (a gateway-placement engine keeps
   *  neither there; the run form still remembers them). A searched axis
   *  survives independently of this flag. */
  persisted?: boolean;
  /** Shapes this machine refused to launch (a context it cannot hold, an
   *  engine that died before READY). The job ranks what it measured and names
   *  these instead of failing outright. */
  skipped?: Array<{ ctx: number; headroom: boolean; reason: string; label?: string }>;
  /** The optional axes this job searched (backend: `TuneAxes`). */
  axes?: { drafting?: boolean };
  lines: Array<{ at: number; text: string }>;
  startedAt: number;
  finishedAt?: number;
  error?: string;
}

export interface LocalRunOptions {
  ctx: number;
  ngl: number;
  kvCacheQ8: boolean;
  autoRestart: boolean;
  /** Resource mode: true reserves VRAM/RAM headroom for the desktop and OS
   *  ("leave room"), false budgets nearly everything ("full performance"). */
  headroom: boolean;
  extraArgs: string[];
}

export interface LocalRun {
  requestDefaults?: { temperature?: number };
  id: string;
  modelId: string;
  engine: string;
  target: string;
  binary: string;
  host: string;
  port: number;
  pid: number | null;
  status: LocalRunStatus;
  ctx: number;
  ngl: number;
  options: LocalRunOptions;
  startedAt: number;
  readyAt?: number;
  stoppedAt?: number;
  exitCode?: number | null;
  lastError?: string;
  /** Machine-readable class of `lastError` (backend `LocalRun.lastErrorCode`);
   *  the console localizes on this and keeps `lastError` as the raw detail.
   *  Absent on runs recorded before the field existed. */
  lastErrorCode?: string;
  restarts: number;
  /** Auxiliary processes of this run (a vision sidecar, a helper server…). */
  aux?: Array<{ name: string; pid: number | null; port?: number }>;
  apiPath: string;
}

export interface LocalRunsResponse {
  status: 'ok';
  runs: LocalRun[];
}

/**
 * A rolling timing observation (ADR-0046 §3): `avg` over every sample since
 * this process started counting, `last` for "right now". `samples` lets the
 * page say "3 samples" instead of presenting a one-request average as a trend.
 */
export interface LocalRateSample {
  samples: number;
  avg: number;
  last: number;
}

/** Gateway-side counters for one run (ADR-0046 §2) — process-local by design.
 *  Mirrors backend `LocalRunStats`. */
export interface LocalRunStats {
  runId: string;
  inFlight: number;
  requests: number;
  errors: number;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  /** Request start → first GENERATED delta of any kind (reasoning, refusal,
   *  tool arguments or answer text); null until one path reported it. */
  ttftMs: LocalRateSample | null;
  /** Output tokens ÷ decode window (first generated delta → stream end); null
   *  until a streamed path relayed enough deltas to bound a window. */
  decodeTps: LocalRateSample | null;
  /** True when every observation came from a buffered path, so `ttftMs` means
   *  "the whole response", not a first-token wait. */
  bufferedOnly: boolean;
  lastRequestAt: number;
  /** Epoch ms this process began counting (a restart resets the window). */
  since: number;
}

/** One monitor-board row: the run record plus its counters.
 *
 *  `stats` is `null` when THIS gateway process never observed the run — a
 *  record from an earlier boot, or a run that has not served a request yet.
 *  Null is not zero: rendering it as "0 requests" would state, about a record
 *  that may have served plenty, exactly the opposite of the truth. */
export interface LocalMonitorRow {
  run: LocalRun;
  stats: LocalRunStats | null;
}

/** One GPU process's VRAM footprint, as the driver reported it. */
export interface LocalMachineVramProcess {
  pid: number;
  usedBytes: number;
}

/** The discrete-GPU half of a host snapshot (mirrors backend `MachineVram`).
 *  `null` on the snapshot means "no GPU answered" — or, until `vramProbed`
 *  flips, "not measured yet". */
export interface LocalMachineVram {
  usedBytes: number;
  totalBytes: number;
  utilizationPct: number | null;
  temperatureC: number | null;
  gpus: string[];
  /** Best effort: a WDDM driver often reports a partial list, so a missing pid
   *  means "unknown", never "zero". */
  procs: LocalMachineVramProcess[];
  /** When this reading was taken — it rides a slower beat than `sampledAt`. */
  at: number;
}

/** Host RAM/CPU/VRAM as the gateway host sees them (backend `MachineSnapshot`).
 *  The model runs on the gateway host, so these ARE the machine serving it. */
export interface LocalMachineSnapshot {
  processes?: Array<{ pid: number; parentPid: number; rssBytes: number }>;
  sampledAt: number;
  platform: string;
  arch: string;
  cpuModel: string;
  cores: number;
  /** Logical cores busy — "4 / 16 cores" rather than a bare percentage. */
  cpuBusyCores: number;
  cpuPct: number;
  ramTotalBytes: number;
  ramUsedBytes: number;
  vram: LocalMachineVram | null;
  /** A GPU probe has completed, so a null `vram` means "none answered". */
  vramProbed: boolean;
}

export interface LocalMonitorResponse {
  status: 'ok';
  runs: LocalMonitorRow[];
  summary: {
    totalRuns: number;
    liveRuns: number;
    inFlight: number;
    /** The gateway's own listen port — where clients point. */
    gatewayPort: number;
    /** Start of the counters window (this gateway process boot). A row whose
     *  `stats` is null predates it. Absent on an older gateway. */
    countersSince?: number;
    now: number;
  };
  /** Absent on a gateway that predates host sampling. */
  machine?: LocalMachineSnapshot | null;
}

export interface LocalRunLogLine {
  id: string;
  ts: number;
  stream: 'stdout' | 'stderr' | 'gateway';
  text: string;
}

/** The automatic-layer-plan estimate for one (model, engine target, ctx) triple. */
export interface LocalPlacementPlan {
  backend: string;
  layers: number;
  gpuLayers: number;
  fullGpu: boolean;
  ctx: number;
  kvBytes: number;
  vramBytes: number;
  vramTotalBytes: number;
  ramBytes: number;
  ramTotalBytes: number;
  /** RAM the plan refused to spend (the resource switch's reserve). */
  ramReserveBytes: number;
  diskStreamed: boolean;
  estTokPerSec: number;
  maxCtx?: number;
  /** Bytes the drafter loads beside the model (absent = none). Split out so
   *  the panel names the cost instead of folding it into an unexplained total. */
  draftBytes?: number;
  draftVramBytes?: number;
}

/** The drafter the plan will load beside the model (ADR-0045). */
export interface LocalPlanDraft {
  /** `draft` today — the role word the engine declared. */
  role: string;
  /** Basename, for the label. */
  name: string;
  path: string;
  bytes: number;
  vramBytes: number;
  /** Why it would not load, in the engine's own words (missing file, a
   *  vocabulary that does not match). Absent = the gateway knows of none. */
  problem?: string;
}

/** One process of a launch, as the command panel shows it (the engine's argv). */
export interface LocalLaunchProcess {
  key: string;
  /** Short name (`engine`, `vision`) — the same word the log drawer prefixes. */
  name: string;
  cmd: string;
  args: string[];
  cwd: string;
  aux: boolean;
  port?: number;
  /** Files this process is handed, with the content a preview would write
   *  a generated run config). */
  derived?: { path: string; content: string }[];
}

/** The exact command(s) a launch would spawn (backend `LocalLaunchCommand`). */
export interface LocalLaunchCommand {
  engine: string;
  target: string;
  backend: string;
  /** The ctx/ngl the runner resolved for this preview (auto already applied). */
  ctx: number;
  ngl: number;
  /** The next free run port. A preview only: the launch re-allocates. */
  port: number;
  /** The engine process first, auxiliary sidecars after. */
  processes: LocalLaunchProcess[];
}

export interface LocalStorageInfo {
  media: 'ssd' | 'hdd' | 'network' | 'unknown';
  bus?: string;
  mount?: string;
  device?: string;
}

export interface LocalSmartLaunchCandidate {
  engine: string;
  engineName: string;
  target: string;
  targetLabel: string;
  backend: string;
  options: {
    ctx: number;
    ngl: number;
    kvCacheQ8: boolean;
    headroom: boolean;
    extraArgs: string[];
  };
  profile: Record<string, unknown> | null;
  summary: LocalEngineText | null;
  speed: number | null;
  vram: number | null;
  ram: number | null;
  pressure: number | null;
  disk: boolean;
  score: number;
  usable: boolean;
  error?: string;
}

export interface LocalSmartRecommendResponse {
  status: 'ok';
  mode: 'balanced' | 'performance';
  best: LocalSmartLaunchCandidate | null;
  candidates: LocalSmartLaunchCandidate[];
  profileApplied: boolean;
  model: LocalInstalledModel;
}

export interface LocalPlanResponse {
  resourceEstimate?: { vramBytes: number; detail: LocalEngineText } | null;
  status: 'ok';
  /**
   * `planned` = gateway-owned placement: the estimate below IS the launch
   * (ctx/ngl). `declared` = the engine owns placement, so there is no layer
   * plan to preview and `plan` is null (ADR-0044 §5 / ADR-0045).
   */
  mode?: 'planned' | 'declared';
  plan: LocalPlacementPlan | null;
  /** The -ngl the runner would pass for this plan (999 = every layer, -1 = n/a). */
  ngl: number;
  /** The planner's auto context pick; null when the engine decides. */
  autoCtx: number | null;
  /** The context the run will use; for `declared` this is the authority's pick. */
  ctx?: number;
  target: string;
  backend: string;
  /** Discrete GPU names from the machine probe (the "this computer" card). */
  gpus?: string[];
  vramMb: number | null;
  /** Currently free discrete VRAM in MiB; null without a reading. */
  vramFreeMb?: number | null;
  ramBytes: number;
  /** Currently free system RAM in bytes. */
  ramFreeBytes?: number;
  /** Storage hardware holding the model weights (`ssd`, `hdd`, `network`, `unknown`). */
  storage?: LocalStorageInfo;
  /** The backend-owned context ladder the ctx picker renders (never a
   *  frontend copy). */
  ctxLadder?: number[];
  /** The drafter this launch loads beside the model, with the engine's own
   *  reason it would not load. Absent = no extra weights. */
  draft?: LocalPlanDraft;
  /** Present only for `mode: 'declared'` — what the launch actually declares,
   *  in the engine's own words (argv lines + capability rows). */
  declaration?: {
    argv: string[];
    features: Array<{ label: string; on: boolean }>;
    /** Engine-owned rough decode speed (tokens/s) — the estimate card shows
     *  it exactly like the planner's. */
    estTokPerSec?: number;
    /** Bytes the engine maps eagerly at load; the console applies its own
     *  first-load rate to this fact. */
    firstLoadBytes?: number;
    /** Bytes this launch must keep resident in RAM (the expert arena
     *  the pack declares), what the machine can spend on it, and whether that
     *  holds it. `fits: false` means the experts stream off the drive — the
     *  estimate card says so before the launch instead of after a 400 s
     *  silence. */
    ramResident?: { bytes: number; availableBytes: number; fits: boolean };
    /** Values the launch derives for profile fields (the projector the engine
     *  resolved), keyed by field key. The run form echoes them so a blank
     *  override shows what will actually be used. */
    resolved?: Record<string, string>;
    /** Engine-specific advisories for this host + configuration. */
    warnings?: Array<{ code: string; severity: 'warning' | 'info'; message: LocalEngineText }>;
  };
  /** The exact command(s) the launch would spawn — binary, full argv, cwd — for
   *  both placement modes. `null` when the gateway cannot build it yet (see
   *  `commandError`, shown verbatim). */
  command?: LocalLaunchCommand | null;
  /** Why no command could be built (the launch's own refusal, verbatim). */
  commandError?: string;
  /** The shared run controls THIS model's launch honours — one engine may serve
   *  several load mechanisms whose parameters differ (a shape family
   *  takes no `--kv`, an own-path family has no drafter). Absent on an older
   *  gateway; the page then falls back to the engine card's `accepts`. */
  accepts?: LocalEngineRuntimeInfo['accepts'];
  /** The profile override rows this model's launch reads. Absent = render the
   *  engine card's static `profile.groups`, which is the same schema. */
  fields?: LocalEngineProfileGroup[];
  /** The last Speed / Tune reading taken on THIS host for this model+engine
   *  (backend: `ModelBenchmark`). Display only; absent until one is measured. */
  benchmark?: {
    tokPerSec: number;
    tokens: number;
    ms: number;
    ctx: number;
    headroom: boolean;
    /** Sample spread of a repeated reading (absent = one request). */
    stddev?: number;
    at: number;
  };
}

/* ─── Routing-judge criteria (ADR-0001 §4a, admin API client) ────────────── */

/**
 * `routing.auto.workProfile` — WHICH criteria variant the routing judge reads.
 * It selects criteria TEXT only: it never moves the default tier, the adoption
 * floor, `allowedTiers`, `forceTier`, the `routing.mode` pin, a combo, a route
 * entry or the cost ceiling. Mirrors backend `WORK_PROFILES`
 * (`backend/src/types/router.ts`); update both in the same commit.
 */
export const WORK_PROFILES = ['auto', 'coding', 'general'] as const;
export type WorkProfile = (typeof WORK_PROFILES)[number];

/**
 * The RESOLVED variant the judge actually reads — `auto` never reaches it
 * (`router/work-profile.ts` resolves it per request). `balanced` is the neutral
 * ladder an unclassifiable request gets. Mirrors backend `CRITERIA_PROFILES`.
 */
export const CRITERIA_PROFILES = ['balanced', 'coding', 'general'] as const;
export type CriteriaProfile = (typeof CRITERIA_PROFILES)[number];

/**
 * The whole criteria surface the gateway would send, every variant included
 * (`GET /api/admin/decider/criteria`). Mirrors backend `JudgeCriteriaSnapshot`
 * 1:1 by contract name — the console renders the ladder the judge reads instead
 * of carrying its own copy of it.
 */
export interface JudgeCriteriaSnapshot {
  tierInstructions: string;
  tierCriteria: Record<CriteriaProfile, Record<TierName, string>>;
  effortInstructions: string;
  effortCriteria: Record<ReasoningEffort, string>;
}

export const api = {
  async getStatus(): Promise<GatewayStatusResponse> {
    const res = await fetch('/api/admin/status');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  },

  /** Client roster only — the slow half (subprocess version probes) of the
   *  old aggregated status, now fetched on demand instead of every poll.
   *  `refresh` bypasses the backend roster SWR cache (the manual button). */
  async getClients(refresh = false): Promise<ClientRosterResponse> {
    const res = await fetch('/api/admin/clients' + (refresh ? '?refresh=1' : ''));
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  },

  /** Manual "check for new client versions" — bypasses the checker's TTL.
   *  Display-only: the gateway asks the registries its hooks declare and
   *  installs nothing. */
  async checkClientUpdates(): Promise<Record<string, ClientUpdateInfo>> {
    const res = await fetch('/api/admin/clients/update-check', { method: 'POST' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = (await res.json()) as { updates?: Record<string, ClientUpdateInfo> };
    return body.updates ?? {};
  },

  /** Release update check — cached in the gateway; the first read starts the
   *  background GitHub call and answers `checking: true`. */
  async getUpdateCheck(): Promise<UpdateCheckResponse> {
    const res = await fetch('/api/admin/update-check');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  },

  /** THE ONE traffic-timeline read. `scope=live` returns the merged tail
   *  (ring + plugin feeds); `scope=history` runs the backend's federated
   *  paged scan over every persisted source and returns an exact total. */
  async getProxyTimeline(params: {
    scope: 'live' | 'history';
    page?: number;
    limit?: number;
    kind?: string;
    method?: string;
    status?: string;
    host?: string;
  }): Promise<ProxyTimelineResponse> {
    const q = new URLSearchParams({ scope: params.scope });
    if (params.page) q.set('page', String(params.page));
    if (params.limit) q.set('limit', String(params.limit));
    for (const k of ['kind', 'method', 'status', 'host'] as const) {
      if (params[k]) q.set(k, params[k]!);
    }
    const res = await fetch(`/api/admin/proxy/ingress/log?${q}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  },

  /** Host summary of traffic observed through the ingress proxy: one row per
   *  destination hostname aggregated from the proxy access log and the plugin
   *  traffic feeds. `since` (epoch ms) narrows to a sliding window; `kind`
   *  narrows to plain HTTP / CONNECT tunnels / intercepted model exchanges. */
  async getProxyHosts(params: { since?: number; kind?: 'http' | 'connect' | 'plugin' } = {}): Promise<ProxyHostsResponse> {
    const q = new URLSearchParams();
    if (params.since) q.set('since', String(params.since));
    if (params.kind) q.set('kind', params.kind);
    const qs = q.toString();
    const res = await fetch(`/api/admin/proxy/ingress/hosts${qs ? `?${qs}` : ''}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  },

  /** HISTORY delete by FILTER — deletes every persisted row matching the
   *  same filter vocabulary the history query uses, across ALL sources
   *  (proxy day JSONL + plugin feeds). The rewrite runs as ONE background
   *  worker task: `started` means accepted (202), `busy` means one is already
   *  running (409) — poll `getProxyHistoryDeleteStatus` for progress/counts. */
  async startProxyHistoryDelete(params: {
    kind?: string;
    method?: string;
    status?: string;
    host?: string;
  }): Promise<{ status: 'started' | 'busy'; task: ProxyHistoryDeleteTask }> {
    const res = await fetch('/api/admin/proxy/ingress/log/history/delete', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(params),
    });
    if (res.status === 409) return { status: 'busy', task: (await res.json()).task };
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  },

  /** The single history-delete task's current state. */
  async getProxyHistoryDeleteStatus(): Promise<{ status: string; task: ProxyHistoryDeleteTask }> {
    const res = await fetch('/api/admin/proxy/ingress/log/history/delete');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  },

  /** Captured body by its opaque token — the one body endpoint. */
  async getTrafficBody(token: string): Promise<ArrayBuffer> {
    const res = await fetch(`/api/admin/traffic-body/${encodeURIComponent(token)}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.arrayBuffer();
  },

  /** Hide exactly these rows from the LIVE view. Never deletes on disk: the
   *  persisted day JSONL and body sidecars stay, so History still lists the
   *  same rows and can delete them there. */
  async clearLiveTraffic(body: {
    proxy: { key: string; ts: number }[];
    plugins: Record<string, { key: string; ts: number }[]>;
  }): Promise<{ hidden: { proxy: number; plugins: Record<string, number> } }> {
    const res = await fetch('/api/admin/traffic-live-clear', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return (await res.json()) as { hidden: { proxy: number; plugins: Record<string, number> } };
  },
  async clearTrafficLog(): Promise<{ cleared: string[] }> {
    const res = await fetch('/api/admin/traffic-clear', { method: 'POST' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return (await res.json()) as { cleared: string[] };
  },


  async getPluginTrafficDecoders(): Promise<PluginTrafficDecodersResponse> {
    const res = await fetch('/api/admin/plugin-traffic');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  },

  async getPluginTraffic(decoder: string): Promise<PluginTrafficResponse> {
    const res = await fetch(`/api/admin/plugin-traffic/${encodeURIComponent(decoder)}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  },
  async getGlobalProxy(): Promise<GlobalProxyStatus> {
    const res = await fetch('/api/admin/proxy/global');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  },
  /** Explain which layers would handle a URL: capture, ingress rule, DNS, egress. */
  async probeProxyPath(url: string): Promise<ProxyPathProbeResult> {
    const res = await fetch('/api/admin/proxy/path-probe', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url }),
    });
    if (!res.ok) {
      let code = `HTTP ${res.status}`;
      try {
        const body = (await res.json()) as { code?: string; message?: string };
        if (body?.code) code = body.code;
        else if (body?.message) code = body.message;
      } catch {
        /* non-JSON error body — keep the status */
      }
      throw new Error(code);
    }
    return res.json();
  },
  async getProxyCaMeta(): Promise<CaMeta> {
    const res = await fetch('/api/admin/proxy/ingress/ca/meta');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    // The route answers `{ status: 'ok', ...CaMeta }`; `status` is transport
    // bookkeeping (a non-ok answer throws above), not part of the contract.
    const { status: _status, ...meta } = (await res.json()) as CaMeta & { status?: string };
    return meta;
  },
  /**
   * Is the CA trusted by the platform store? Tri-state and cached 60s in the
   * backend; `force` bypasses the cache for an operator re-check right after
   * installing the certificate.
   */
  async getProxyCaTrust(force = false): Promise<CaTrustResponse> {
    const res = await fetch(`/api/admin/proxy/ingress/ca/trust${force ? '?force=1' : ''}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const { status: _status, ...trust } = (await res.json()) as CaTrustResponse & { status?: string };
    return trust;
  },

  /**
   * WHICH OCR roots are installed (on-demand detection, never cached). The
   * trust route above finds ONE fingerprint and cannot see leftovers from a CA
   * rotation; this lists every root the stores hold and marks the active one.
   */
  async getProxyCaInstalled(): Promise<CaInventoryResponse> {
    const res = await fetch('/api/admin/proxy/ingress/ca/installed');
    if (!res.ok) {
      // The admin envelope carries the reason (`{success:false,message}`). Showing
      // only `HTTP 400` would hide WHY the pass refused to run.
      let detail = `HTTP ${res.status}`;
      try {
        const body = (await res.json()) as { message?: string };
        if (body?.message) detail = body.message;
      } catch {
        /* non-JSON error body — keep the status */
      }
      throw new Error(detail);
    }
    const { status: _status, ...report } = (await res.json()) as CaInventoryResponse & { status?: string };
    return report;
  },

  /**
   * Lint + dry-run the ingress-proxy rule table (ADR-0018). The backend runs the
   * SAME resolver the proxy routes use, so the preview can never disagree with the
   * live decision. Pass `rules` to test UNSAVED edits.
   */
  async resolveIngressProxyRules(args: {
    host?: string;
    rules?: IngressProxyRule[];
    intercept?: InterceptPosture;
  }): Promise<RulesResolveResponse> {
    const res = await fetch('/api/admin/proxy/ingress/rules/resolve', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(args),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  },

  /**
   * Tighten the rule table to the allowlist posture (ADR-0018 Revision 4):
   * the catch-all becomes a blind tunnel (same egress) and `intercept` goes to
   * `claims`. Only the operator can trigger it — nothing runs on boot.
   */
  async tightenIngressProxyRules(): Promise<TightenRulesResponse> {
    const res = await fetch('/api/admin/proxy/ingress/tighten', { method: 'POST' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  },

  /**
   * Apply the saved ingress config to the listeners without a gateway restart.
   * Result-object style (like `MihomoOpResult`): a refusal is a NORMAL answer
   * (ports taken → 409), not an exception, so the caller renders it instead of
   * a generic HTTP error.
   */
  async restartIngressProxy(): Promise<IngressRestartResult> {
    const res = await fetch('/api/admin/proxy/ingress/restart', { method: 'POST' });
    const body = (await res.json().catch(() => null)) as
      | ({ status: 'ok'; ingressProxy?: IngressProxyRuntimeStatus })
      | ({ status: 'error'; code?: string; message?: string; detail?: IngressStartErrorDetail })
      | null;
    if (!res.ok || !body || body.status !== 'ok') {
      const err = (body ?? {}) as { code?: string; message?: string; detail?: IngressStartErrorDetail };
      return {
        ok: false,
        status: 'error',
        code: err.code ?? `HTTP ${res.status}`,
        ...(err.message ? { message: err.message } : {}),
        ...(err.detail ? { detail: err.detail } : {}),
      };
    }
    return { ok: true, status: 'ok', ingressProxy: body.ingressProxy };
  },

  /**
   * Activate a Global Proxy capture mode. System proxy snapshots the pre-OCR
   * OS settings once and keeps them for restore; TUN starts the proxy core
   * with the capture layer and its sealed direct bypass listener.
   */
  async enableGlobalProxy(mode: GlobalProxyMode = 'system-proxy'): Promise<GlobalProxyStatus> {
    const res = await fetch('/api/admin/proxy/global/enable', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode }),
    });
    if (!res.ok) {
      // The route answers a code body (e.g. `ingress-not-running`) — surface
      // the code, not the transport status, so the console can localize it. A
      // `detail` (the OS error on enable failure) rides along.
      let code = `HTTP ${res.status}`;
      let detail: string | undefined;
      try {
        const body = (await res.json()) as { code?: string; detail?: string };
        if (body?.code) code = body.code;
        if (typeof body?.detail === 'string' && body.detail.trim()) detail = body.detail.trim();
      } catch {}
      const err = new Error(code) as Error & { detail?: string };
      if (detail) err.detail = detail;
      throw err;
    }
    return res.json();
  },

  /** Exit Global Proxy capture; `deep` also cleans machine proxy leftovers on every platform. */
  async exitGlobalProxy(deep = false): Promise<GlobalProxyExitResult> {
    const res = await fetch('/api/admin/proxy/global/exit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ deep }),
    });
    if (!res.ok) {
      // The route answers a code body (e.g. `tun-stop-failed`) — surface the
      // code, not the transport status, so the console can localize it. A
      // `detail` (e.g. the OS command error on exit-failed) rides along.
      let code = `HTTP ${res.status}`;
      let detail: string | undefined;
      try {
        const body = (await res.json()) as { code?: string; detail?: string };
        if (body?.code) code = body.code;
        if (typeof body?.detail === 'string' && body.detail.trim()) detail = body.detail.trim();
      } catch {}
      const err = new Error(code) as Error & { detail?: string };
      if (detail) err.detail = detail;
      throw err;
    }
    return res.json();
  },

  /** List this machine's TUN adapters and which one carries the route to the
   *  Internet. On demand only — one platform command per call, never polled. */
  async listTunAdapters(): Promise<TunAdapterList> {
    const res = await fetch('/api/admin/proxy/global/tun-adapters');
    if (!res.ok) {
      // The route answers a code body (`probe-failed`) — surface the code so
      // the console can localize it.
      let code = `HTTP ${res.status}`;
      try {
        const body = (await res.json()) as { code?: string };
        if (body?.code) code = body.code;
      } catch {}
      throw new Error(code);
    }
    return res.json();
  },

  /** Uninstall the leftover Wintun adapters that were ticked (`device` names
   *  from the listing). The backend recomputes who is a candidate from a fresh
   *  listing — the tick can only narrow — and on an unprivileged gateway the
   *  OS asks for the administrator once. */
  async removeTunAdapterLeftovers(devices: string[]): Promise<TunAdapterRemovalResult> {
    const res = await fetch('/api/admin/proxy/global/tun-adapters/remove-leftovers', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ devices }),
    });
    if (!res.ok) {
      // The route answers a code body (`elevation-declined`, `nothing-to-remove`,
      // …) — surface the code so the console can localize it.
      let code = `HTTP ${res.status}`;
      try {
        const body = (await res.json()) as { code?: string };
        if (body?.code) code = body.code;
      } catch {}
      throw new Error(code);
    }
    return res.json();
  },

  async getRouteEntries(params: { limit?: number; offset?: number; q?: string; sort?: 'updatedAt' | 'hitCount' | 'sessionCount' } = {}): Promise<RouteEntriesListResponse> {
    const qs = new URLSearchParams();
    if (params.limit !== undefined) qs.set('limit', String(params.limit));
    if (params.offset !== undefined) qs.set('offset', String(params.offset));
    if (params.q) qs.set('q', params.q);
    if (params.sort) qs.set('sort', params.sort);
    const res = await fetch(`/api/admin/route-entries?${qs.toString()}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  },

  /** `profile` addresses one learned row by the variant it was learned under;
   *  omitted → the prompt's human row (else its learned row). A human edit
   *  replaces every learned row of the prompt. */
  async updateRouteEntry(
    hash: string,
    body: { tier: string; effort?: string | null },
    profile?: CriteriaProfile
  ): Promise<void> {
    const qs = profile ? `?profile=${encodeURIComponent(profile)}` : '';
    const res = await fetch(`/api/admin/route-entries/${encodeURIComponent(hash)}${qs}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err?.message || `HTTP ${res.status}`);
    }
  },

  /** `profile` deletes that variant's learned row; omitted → the prompt's
   *  human row and any learned rows of the prompt. */
  async deleteRouteEntry(hash: string, profile?: CriteriaProfile): Promise<void> {
    const qs = profile ? `?profile=${encodeURIComponent(profile)}` : '';
    const res = await fetch(`/api/admin/route-entries/${encodeURIComponent(hash)}${qs}`, { method: 'DELETE' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
  },

  async clearRouteEntries(): Promise<number> {
    const res = await fetch(`/api/admin/route-entries`, { method: 'DELETE' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const json = await res.json();
    return json.removed ?? 0;
  },

  /** Last REAL decision wire attempt (cache hits never overwrite it). */
  async getDecisionOutcome(): Promise<{
    ts: number;
    modelId: string;
    ok: boolean;
    error?: string;
    latencyMs?: number;
  } | null> {
    const res = await fetch('/api/admin/decider/outcome');
    if (!res.ok) return null;
    const json = await res.json();
    return json?.outcome ?? null;
  },

  /** The routing judge's criteria — the ONE source of the text the judge reads
   *  (ADR-0001 §4a). `workProfile` is the CONFIGURED value, so the decision
   *  playground can preview the variant this install resolves to (`auto`
   *  previews the neutral `balanced` ladder). */
  async getDeciderCriteria(): Promise<{
    criteria: JudgeCriteriaSnapshot;
    workProfile: WorkProfile;
  }> {
    const res = await fetch('/api/admin/decider/criteria');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const json = await res.json();
    return { criteria: json?.criteria, workProfile: json?.workProfile };
  },

  /** Judge decision-sample sink: bytes against its ceiling + pause state. */
  async getDecisionDataset(): Promise<{
    enabled: boolean;
    path: string;
    sizeBytes: number;
    capBytes: number;
    paused: boolean;
  }> {
    const res = await fetch('/api/admin/decider/dataset');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return (await res.json()).dataset;
  },

  /** Archive the sample file aside (never truncate) so collection resumes. */
  async archiveDecisionDataset(): Promise<{ ok: boolean; archivedAs?: string; error?: string }> {
    const res = await fetch('/api/admin/decider/dataset', { method: 'DELETE' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const json = await res.json();
    return { ok: json.ok, archivedAs: json.archivedAs, error: json.error };
  },

  /** Comment-dictionary language for config.yaml (re-)annotation: derived
   *  from the UI locale; the backend dictionaries only ship zh-CN and en —
   *  every other UI locale maps to en. */
  commentLang(): 'zh-CN' | 'en' {
    const ui = (typeof localStorage !== 'undefined' && localStorage.getItem('ocr_lang')) || 'zh';
    return ui === 'zh' ? 'zh-CN' : 'en';
  },

  async getConfig(): Promise<any> {
    const res = await fetch('/api/admin/config');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = await res.json();
    // Unwrap the { status, config } envelope — consumers want the RouterConfig
    // object itself (SettingsPage/AutoPage save it back via saveConfig).
    return body?.config ?? body;
  },

  async saveConfig(config: any): Promise<{ status: string; message: string; proxy?: unknown }> {
    const res = await fetch('/api/admin/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(config),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      const error = new Error(err.message || `HTTP ${res.status}`) as Error & { code?: string };
      if (typeof err.code === 'string') error.code = err.code;
      throw error;
    }
    return res.json();
  },
  /** Dynamic comment-panel data: the zh-CN/en comment dictionaries for
   *  config.yaml fields (config.yaml itself carries no comments on disk). */
  async getConfigComments(lang: 'zh-CN' | 'en'): Promise<{
    status: string;
    lang: string;
    header: string;
    fields: Record<string, string>;
  }> {
    const res = await fetch(`/api/admin/config/comments?lang=${lang}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  },
  async getHeadroomSidecar(): Promise<HeadroomSidecarStatus> {
    const res = await fetch('/api/admin/headroom/sidecar');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  },

  async startHeadroomSidecar(): Promise<HeadroomSidecarOpResult> {
    const res = await fetch('/api/admin/headroom/sidecar/start', { method: 'POST' });
    return res.json();
  },

  async stopHeadroomSidecar(): Promise<HeadroomSidecarOpResult> {
    const res = await fetch('/api/admin/headroom/sidecar/stop', { method: 'POST' });
    return res.json();
  },

  async getMihomoStatus(): Promise<MihomoStatus> {
    const res = await fetch('/api/admin/proxy/mihomo/status');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  },

  async getMihomoRules(): Promise<MihomoRuleRow[]> {
    const res = await fetch('/api/admin/proxy/mihomo/rules');
    const body = await res.json().catch(() => null);
    if (!res.ok) throw mihomoError(body, res.status);
    return (body?.rules ?? []) as MihomoRuleRow[];
  },

  async probeMihomoRule(target: string, opts?: { timeoutMs?: number; signal?: AbortSignal }): Promise<MihomoRuleProbeResult> {
    const res = await fetch('/api/admin/proxy/mihomo/rules/probe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: opts?.signal,
      body: JSON.stringify({
        target,
        ...(opts?.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
      }),
    });
    const body = await res.json().catch(() => null);
    if (!res.ok) throw mihomoError(body, res.status);
    return body as MihomoRuleProbeResult;
  },

  async setMihomoRoutingMode(mode: MihomoRoutingMode): Promise<MihomoRoutingModeResult> {
    const res = await fetch('/api/admin/proxy/mihomo/routing-mode', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode }),
    });
    const body = await res.json().catch(() => null);
    if (!res.ok) throw mihomoError(body, res.status);
    return body as MihomoRoutingModeResult;
  },

  /** Parses a subscription (or pasted rules) into a DRAFT — nothing is saved. */
  async importMihomoRules(input: MihomoRuleImportInput): Promise<MihomoRuleImportResult> {
    const res = await fetch('/api/admin/proxy/mihomo/rules/import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
    const body = await res.json().catch(() => null);
    if (!res.ok) throw mihomoError(body, res.status);
    return body as MihomoRuleImportResult;
  },

  /** Writes the whole ordered rule list and lets the core pick it up. */
  async setMihomoCustomRules(rules: MihomoCustomRule[], matchTarget?: MihomoRuleTarget): Promise<MihomoCustomRulesResult> {
    const res = await fetch('/api/admin/proxy/mihomo/rules', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rules, ...(matchTarget !== undefined ? { matchTarget } : {}) }),
    });
    const body = await res.json().catch(() => null);
    if (!res.ok) throw mihomoError(body, res.status);
    return body as MihomoCustomRulesResult;
  },

  /** The LAN baseline, the opt-in CN direct rows and the split presets. */
  async getMihomoRulePresets(country?: string): Promise<MihomoRulePresets> {
    const query = country && /^[A-Za-z]{2}$/.test(country) ? `?country=${encodeURIComponent(country.toUpperCase())}` : '';
    const res = await fetch(`/api/admin/proxy/mihomo/rules/presets${query}`);
    const body = await res.json().catch(() => null);
    if (!res.ok) throw mihomoError(body, res.status);
    return body as MihomoRulePresets;
  },

  async getMihomoRuleProviders(): Promise<MihomoRuleSetReport & { status: 'ok'; catalog: MihomoRuleCatalogEntry[]; catalogMeta: MihomoRuleCatalogMeta }> {
    const res = await fetch('/api/admin/proxy/mihomo/rule-providers');
    const body = await res.json().catch(() => null);
    if (!res.ok) throw mihomoError(body, res.status);
    return body;
  },

  async getMihomoRuleProviderCatalog(): Promise<MihomoRuleCatalogResult> {
    const res = await fetch('/api/admin/proxy/mihomo/rule-providers/catalog');
    const body = await res.json().catch(() => null);
    if (!res.ok) throw mihomoError(body, res.status);
    return body as MihomoRuleCatalogResult;
  },

  async refreshMihomoRuleProviderCatalog(route: MihomoGeoRoute = 'machine'): Promise<MihomoRuleCatalogResult> {
    const res = await fetch('/api/admin/proxy/mihomo/rule-providers/catalog/refresh', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ route }),
    });
    const body = await res.json().catch(() => null);
    if (!res.ok) throw mihomoError(body, res.status);
    return body as MihomoRuleCatalogResult;
  },

  async getMihomoRuleProviderCatalogContent(
    id: string,
    opts: { route?: MihomoGeoRoute; q?: string; offset?: number; limit?: number; signal?: AbortSignal } = {},
  ): Promise<MihomoRuleSetContentPage> {
    const params = new URLSearchParams();
    if (opts.route) params.set('route', opts.route);
    if (opts.q) params.set('q', opts.q);
    if (opts.offset !== undefined) params.set('offset', String(opts.offset));
    if (opts.limit !== undefined) params.set('limit', String(opts.limit));
    const qs = params.toString();
    const res = await fetch(`/api/admin/proxy/mihomo/rule-providers/catalog/${encodeURIComponent(id)}/content${qs ? `?${qs}` : ''}`, {
      signal: opts.signal,
    });
    const body = await res.json().catch(() => null);
    if (!res.ok) throw mihomoError(body, res.status);
    return body as MihomoRuleSetContentPage;
  },

  async getMihomoRuleProviderContent(
    id: string,
    opts: { q?: string; offset?: number; limit?: number; signal?: AbortSignal } = {},
  ): Promise<MihomoRuleSetContentPage> {
    const params = new URLSearchParams();
    if (opts.q) params.set('q', opts.q);
    if (opts.offset !== undefined) params.set('offset', String(opts.offset));
    if (opts.limit !== undefined) params.set('limit', String(opts.limit));
    const qs = params.toString();
    const res = await fetch(`/api/admin/proxy/mihomo/rule-providers/${encodeURIComponent(id)}/content${qs ? `?${qs}` : ''}`, {
      signal: opts.signal,
    });
    const body = await res.json().catch(() => null);
    if (!res.ok) throw mihomoError(body, res.status);
    return body as MihomoRuleSetContentPage;
  },

  async createMihomoRuleProvider(draft: MihomoRuleProvider): Promise<MihomoRuleProviderSaveResult> {
    const res = await fetch('/api/admin/proxy/mihomo/rule-providers', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(draft),
    });
    const body = await res.json().catch(() => null);
    if (!res.ok) throw mihomoError(body, res.status);
    return body as MihomoRuleProviderSaveResult;
  },

  async updateMihomoRuleProvider(id: string, draft: Omit<MihomoRuleProvider, 'id'>): Promise<MihomoRuleProviderSaveResult> {
    const res = await fetch(`/api/admin/proxy/mihomo/rule-providers/${encodeURIComponent(id)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...draft, id }),
    });
    const body = await res.json().catch(() => null);
    if (!res.ok) throw mihomoError(body, res.status);
    return body as MihomoRuleProviderSaveResult;
  },

  async deleteMihomoRuleProvider(id: string, force = false): Promise<MihomoRuleProviderDeleteResult> {
    const res = await fetch(`/api/admin/proxy/mihomo/rule-providers/${encodeURIComponent(id)}${force ? '?force=true' : ''}`, {
      method: 'DELETE',
    });
    const body = await res.json().catch(() => null);
    if (!res.ok) throw mihomoError(body, res.status);
    return body as MihomoRuleProviderDeleteResult;
  },

  /**
   * Download offline rule-set files. NDJSON: `progress` events carry the
   * provider id and byte counts, then exactly one `result` with the fresh
   * report. `id` syncs one provider; absent syncs every enabled provider.
   */
  async syncMihomoRuleProviders(opts: MihomoRuleProviderSyncInput = {}): Promise<MihomoRuleSetSyncResult> {
    const res = await fetch('/api/admin/proxy/mihomo/rule-providers/sync', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...(opts.id ? { id: opts.id } : {}),
        ...(opts.route ? { route: opts.route } : {}),
        ...(opts.refresh ? { refresh: true } : {}),
        ...(opts.restart ? { restart: true } : {}),
      }),
      signal: opts.signal,
    });
    const contentType = res.headers.get('content-type') || '';
    if (!res.body || !contentType.includes('ndjson')) {
      const body = await res.json().catch(() => null);
      if (!res.ok) throw mihomoError(body, res.status);
      return body as MihomoRuleSetSyncResult;
    }
    let out: MihomoRuleSetSyncResult | null = null;
    await readNdjsonLines(res, (line) => {
      let evt: Record<string, unknown>;
      try {
        evt = JSON.parse(line) as Record<string, unknown>;
      } catch {
        return; // A malformed line must not kill the stream — skip it.
      }
      if (evt.type === 'progress' && typeof evt.downloaded === 'number') {
        opts.onProgress?.(typeof evt.file === 'string' ? evt.file : '', evt.downloaded, typeof evt.total === 'number' ? evt.total : 0);
      } else if (evt.type === 'result') {
        out = evt as unknown as MihomoRuleSetSyncResult;
      }
    });
    if (!out) throw new Error(`rule-set sync stream ended without a result (HTTP ${res.status})`);
    return out;
  },

  async getMihomoGeo(): Promise<MihomoGeoReport> {
    const res = await fetch('/api/admin/proxy/mihomo/geo');
    const body = await res.json().catch(() => null);
    if (!res.ok) throw mihomoError(body, res.status);
    return body as MihomoGeoReport;
  },

  /**
   * Download the geo databases GEOIP/GEOSITE rules need. NDJSON: `progress`
   * events carry the asset key and byte counts, then exactly one `result`
   * (total 0 = unknown size). `route` picks the egress: `machine` (default) is
   * the machine's own network, `node` goes through the proxy core. `refresh`
   * replaces files that already exist; without it only missing files are
   * fetched.
   */
  async downloadMihomoGeo(
    route: MihomoGeoRoute,
    opts: { refresh?: boolean; restart?: boolean; onProgress?: (file: string, downloaded: number, total: number) => void; signal?: AbortSignal } = {},
  ): Promise<MihomoGeoDownloadResult> {
    const res = await fetch('/api/admin/proxy/mihomo/geo', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ route, refresh: opts.refresh === true, ...(opts.restart ? { restart: true } : {}) }),
      signal: opts.signal,
    });
    const contentType = res.headers.get('content-type') || '';
    if (!res.body || !contentType.includes('ndjson')) {
      const body = await res.json().catch(() => null);
      if (!res.ok) throw mihomoError(body, res.status);
      return body as MihomoGeoDownloadResult;
    }
    let out: MihomoGeoDownloadResult | null = null;
    await readNdjsonLines(res, (line) => {
      let evt: Record<string, unknown>;
      try {
        evt = JSON.parse(line) as Record<string, unknown>;
      } catch {
        return; // A malformed line must not kill the stream — skip it.
      }
      if (evt.type === 'progress' && typeof evt.downloaded === 'number') {
        opts.onProgress?.(typeof evt.file === 'string' ? evt.file : '', evt.downloaded, typeof evt.total === 'number' ? evt.total : 0);
      } else if (evt.type === 'result') {
        out = evt as unknown as MihomoGeoDownloadResult;
      }
    });
    if (!out) throw new Error(`geo download stream ended without a result (HTTP ${res.status})`);
    return out;
  },

  async startMihomo(): Promise<MihomoOpResult> {
    const res = await fetch('/api/admin/proxy/mihomo/start', { method: 'POST' });
    return res.json();
  },

  async stopMihomo(): Promise<MihomoOpResult> {
    const res = await fetch('/api/admin/proxy/mihomo/stop', { method: 'POST' });
    return res.json();
  },

  async restartMihomo(): Promise<MihomoOpResult> {
    const res = await fetch('/api/admin/proxy/mihomo/restart', { method: 'POST' });
    return res.json();
  },

  /**
   * Stop a transfer the operator abandoned (`core`, `geo:machine`, `geo:node`).
   * A walk-away fires no event the gateway can observe, so this call IS the stop
   * signal (ADR-0022); the bytes already fetched stay staged and the next click
   * resumes. `keepalive` lets it outlive the page during unmount, and a failure
   * to deliver it is best-effort: the transfer simply finishes as before.
   */
  async cancelMihomoTransfer(transferId: string): Promise<{ status: string; cancelled: boolean }> {
    const res = await fetch('/api/admin/proxy/mihomo/transfers/cancel', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ transferId }),
      keepalive: true,
    }).catch(() => null);
    if (!res) return { status: 'ok', cancelled: false };
    return (await res.json().catch(() => null)) ?? { status: 'ok', cancelled: false };
  },

  /**
   * Install/update the mihomo core binary. The server answers NDJSON because the
   * download is tens of MB: `progress` events carry (downloaded, total) bytes and
   * exactly one `result` carries the install outcome (total 0 = unknown size).
   */
  async installMihomo(
    onProgress?: (downloaded: number, total: number) => void,
    signal?: AbortSignal,
    opts: { restart?: boolean } = {},
  ): Promise<InstallMihomoResult> {
    const res = await fetch('/api/admin/proxy/mihomo/install', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(opts.restart ? { restart: true } : {}),
      signal,
    });
    const contentType = res.headers.get('content-type') || '';
    if (!res.body || !contentType.includes('ndjson')) return res.json();
    let out: InstallMihomoResult | null = null;
    await readNdjsonLines(res, (line) => {
      let evt: Record<string, unknown>;
      try {
        evt = JSON.parse(line) as Record<string, unknown>;
      } catch {
        return; // A malformed line must not kill the stream — skip it.
      }
      if (evt.type === 'progress' && typeof evt.downloaded === 'number') {
        onProgress?.(evt.downloaded, typeof evt.total === 'number' ? evt.total : 0);
      } else if (evt.type === 'result') {
        out = evt as unknown as InstallMihomoResult;
      }
    });
    if (!out) throw new Error(`install stream ended without a result (HTTP ${res.status})`);
    return out;
  },

  /**
   * Install the TUN capture runtime: the proxy core when missing, and on
   * Windows the Wintun driver (official wintun.net archive, SHA-256 verified)
   * beside it. Same NDJSON progress/result shape as `installMihomo`; progress
   * events name the asset being fetched (`mihomo` or `wintun.dll`).
   */
  async installTunRuntime(
    onEvent?: (event: LocalInstallProgress) => void,
    opts: { signal?: AbortSignal; restart?: boolean } = {},
  ): Promise<InstallTunResult> {
    const res = await fetch('/api/admin/proxy/tun/install', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(opts.restart ? { restart: true } : {}),
      signal: opts.signal,
    });
    return readInstallStream<InstallTunResult>(res, onEvent);
  },

  async getMihomoSubscriptions(): Promise<{ status: string; subscriptions: MihomoSubscription[]; providers: MihomoProviderInfo[] }> {
    const res = await fetch('/api/admin/proxy/mihomo/subscriptions');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  },

  /** Cached node identities per subscription, used by the custom-group node
   *  picker. Reads the core's provider cache; never fetches subscription URLs. */
  async getMihomoSubscriptionNodes(): Promise<{ status: string; subscriptions: MihomoSubscriptionNodes[] }> {
    const res = await fetch('/api/admin/proxy/mihomo/subscription-nodes');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  },

  async addMihomoSubscription(body: { name: string; url: string; interval?: number; proxy?: string; enabled?: boolean }): Promise<{ status: string; subscription?: MihomoSubscription; message?: string }> {
    const res = await fetch('/api/admin/proxy/mihomo/subscriptions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw mihomoError(json, res.status);
    return json;
  },

  async updateMihomoSubscription(id: string, body: Partial<MihomoSubscription>): Promise<{ status: string; subscription?: MihomoSubscription; message?: string }> {
    const res = await fetch(`/api/admin/proxy/mihomo/subscriptions/${encodeURIComponent(id)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw mihomoError(json, res.status);
    return json;
  },

  async deleteMihomoSubscription(id: string): Promise<void> {
    const res = await fetch(`/api/admin/proxy/mihomo/subscriptions/${encodeURIComponent(id)}`, { method: 'DELETE' });
    if (!res.ok) {
      const json = await res.json().catch(() => ({}));
      throw mihomoError(json, res.status);
    }
  },

  async refreshMihomoSubscription(id: string): Promise<{ status: string; message?: string }> {
    const res = await fetch(`/api/admin/proxy/mihomo/subscriptions/${encodeURIComponent(id)}/refresh`, { method: 'POST' });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw mihomoError(json, res.status);
    return json;
  },

  async refreshAllMihomoSubscriptions(): Promise<{ status: string; refreshed: string[]; failed: string[] }> {
    const res = await fetch('/api/admin/proxy/mihomo/subscriptions/refresh', { method: 'POST' });
    const json = await res.json().catch(() => ({}));
    if (!res.ok && !json?.refreshed) throw mihomoError(json, res.status);
    return json;
  },

  /** Config rows with the form projection of each YAML-authored mapping. */
  async getMihomoNodes(): Promise<{ status: string; nodes: MihomoManualNode[] }> {
    const res = await fetch('/api/admin/proxy/mihomo/nodes');
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw mihomoError(json, res.status);
    return json;
  },

  /** Protocol/field/enum table driving the node form. */
  async getMihomoNodeCatalog(): Promise<{ status: string } & MihomoNodeCatalog> {
    const res = await fetch('/api/admin/proxy/mihomo/nodes/catalog');
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw mihomoError(json, res.status);
    return json;
  },

  async addMihomoNode(body: Omit<MihomoManualNode, 'id'> | { yaml: string }): Promise<{ status: string; node?: MihomoManualNode; nodes?: MihomoManualNode[]; message?: string }> {
    const res = await fetch('/api/admin/proxy/mihomo/nodes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw mihomoError(json, res.status);
    return json;
  },

  async updateMihomoNode(id: string, body: Partial<MihomoManualNode> | { yaml: string }): Promise<{ status: string; node?: MihomoManualNode; nodes?: MihomoManualNode[]; groups?: MihomoProxyGroupConfig[]; mainGroupGroups?: string[]; selectedNodes?: Record<string, string>; subscriptions?: MihomoSubscription[]; rules?: MihomoCustomRule[]; matchTarget?: string; message?: string }> {
    const res = await fetch(`/api/admin/proxy/mihomo/nodes/${encodeURIComponent(id)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw mihomoError(json, res.status);
    return json;
  },

  async deleteMihomoNode(id: string): Promise<{ status?: string; groups?: MihomoProxyGroupConfig[]; mainGroupGroups?: string[]; selectedNodes?: Record<string, string>; subscriptions?: MihomoSubscription[]; rules?: MihomoCustomRule[]; matchTarget?: string }> {
    const res = await fetch(`/api/admin/proxy/mihomo/nodes/${encodeURIComponent(id)}`, { method: 'DELETE' });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw mihomoError(json, res.status);
    return json;
  },

  async testMihomoNode(body: { server: string; port: number } | { yaml: string }): Promise<{ status: string; reachable?: boolean; ms?: number; error?: string; message?: string }> {
    const res = await fetch('/api/admin/proxy/mihomo/nodes/test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw mihomoError(json, res.status);
    return json;
  },

  /** Connectivity check with TWO routes (`mode`): `tunnel` (default) fetches the
   *  URL THROUGH the current proxy node — it proves the tunnel + URL pair;
   *  `machine` sends the request the way the rest of this machine does — via
   *  the OS system proxy when one is enabled (`via: 'system-proxy'`), directly
   *  otherwise — the baseline that tells a node/subscription fault apart from
   *  a local-egress one. `group` names the RUNNING group shown in the console
   *  (config may differ) and is ignored by the machine route. Unlike
   *  `testMihomoNode` (a direct TCP probe of a node's server), both routes
   *  request the URL itself. */
  async testMihomoUrl(url?: string, group?: string, mode: 'tunnel' | 'machine' = 'tunnel'): Promise<{ status: string; mode?: 'tunnel' | 'machine'; via?: 'direct' | 'system-proxy'; proxy?: string; reachable?: boolean; ms?: number; node?: string; url?: string; error?: string; message?: string }> {
    const body: Record<string, string> = { mode };
    if (url) body.url = url;
    if (group) body.group = group;
    const res = await fetch('/api/admin/proxy/mihomo/test-url', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw mihomoError(json, res.status);
    return json;
  },

  async getMihomoProxies(group?: string): Promise<{ status: string; running: boolean; group: string; groupType?: MihomoGroupType; now?: string | null; groups: MihomoProxyGroup[]; nodes: MihomoProxyNode[]; message?: string }> {
    const qs = group ? `?group=${encodeURIComponent(group)}` : '';
    const res = await fetch(`/api/admin/proxy/mihomo/proxies${qs}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  },

  async getMihomoDashboard(): Promise<MihomoDashboardSnapshot> {
    const res = await fetch('/api/admin/proxy/mihomo/dashboard');
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw mihomoError(json, res.status);
    return {
      status: typeof json.status === 'string' ? json.status : undefined,
      downloadTotal: typeof json.downloadTotal === 'number' ? json.downloadTotal : 0,
      uploadTotal: typeof json.uploadTotal === 'number' ? json.uploadTotal : 0,
      memory: typeof json.memory === 'number' ? json.memory : null,
      connections: Array.isArray(json.connections) ? (json.connections as MihomoConnectionInfo[]) : [],
      at: typeof json.at === 'number' ? json.at : undefined,
    };
  },

  async selectMihomoProxy(group: string, name: string): Promise<{ status: string; group: string; name: string }> {
    const res = await fetch('/api/admin/proxy/mihomo/proxies/select', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ group, name }),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw mihomoError(json, res.status);
    return json;
  },

  async testMihomoDelay(name: string, group = false, url?: string, provider?: string): Promise<{ status: string; delay?: number; delays?: Record<string, number>; message?: string }> {
    const res = await fetch('/api/admin/proxy/mihomo/proxies/test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      // The provider scopes a node name two subscriptions both publish.
      body: JSON.stringify({ name, group, ...(url ? { url } : {}), ...(provider ? { provider } : {}) }),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw mihomoError(json, res.status);
    return json;
  },

  /** The core's captured stdout/stderr, oldest first (bounded ring, memory-only).
   *  `after` = the last row id already held: only newer rows come back. */
  async getMihomoLogs(after?: string): Promise<MihomoLogSlice> {
    const q = after ? `?after=${encodeURIComponent(after)}` : '';
    const res = await fetch(`/api/admin/proxy/mihomo/logs${q}`);
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw mihomoError(json, res.status);
    return {
      lines: Array.isArray(json.lines) ? (json.lines as MihomoCoreLogLine[]) : [],
      reset: json.reset === true,
    };
  },

  async clearMihomoLogs(): Promise<void> {
    const res = await fetch('/api/admin/proxy/mihomo/logs', { method: 'DELETE' });
    if (!res.ok) {
      const json = await res.json().catch(() => ({}));
      throw mihomoError(json, res.status);
    }
  },

  /** DNS lookup lines captured while the time-bounded debug lease is active.
   *  Polling renews the lease, so the gateway restores `warning` when the
   *  console stops asking. */
  async getMihomoDnsLogs(after?: string): Promise<MihomoDnsLogSlice> {
    const q = after ? `?after=${encodeURIComponent(after)}` : '';
    const res = await fetch(`/api/admin/proxy/mihomo/dns-logs${q}`);
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw mihomoError(json, res.status);
    return {
      lines: Array.isArray(json.lines) ? (json.lines as MihomoDnsLogLine[]) : [],
      reset: json.reset === true,
      active: json.active === true,
      expiresAt: typeof json.expiresAt === 'number' ? json.expiresAt : null,
    };
  },

  async setMihomoDnsCapture(active: boolean): Promise<{ active: boolean; expiresAt: number | null }> {
    const res = await fetch('/api/admin/proxy/mihomo/dns-logs/capture', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ active }),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw mihomoError(json, res.status);
    return {
      active: json.active === true,
      expiresAt: typeof json.expiresAt === 'number' ? json.expiresAt : null,
    };
  },

  async clearMihomoDnsLogs(): Promise<void> {
    const res = await fetch('/api/admin/proxy/mihomo/dns-logs', { method: 'DELETE' });
    if (!res.ok) {
      const json = await res.json().catch(() => ({}));
      throw mihomoError(json, res.status);
    }
  },

  /** One-shot resolution through the running core's DNS resolver; A/AAAA
   *  answers carry best-effort geo metadata. `lang` localizes the geo names. */
  async queryMihomoDns(name: string, opts?: { type?: string; lang?: string }): Promise<MihomoDnsQueryResult> {
    const res = await fetch('/api/admin/proxy/mihomo/dns-query', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, type: opts?.type ?? 'A', lang: opts?.lang }),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw mihomoError(json, res.status);
    return {
      name: typeof json.name === 'string' ? json.name : name,
      type: typeof json.type === 'string' ? json.type : 'A',
      rcode: typeof json.rcode === 'number' ? json.rcode : 0,
      answers: Array.isArray(json.answers) ? (json.answers as MihomoDnsAnswer[]) : [],
    };
  },

  /** One-shot IP purity check through the running core's selected node
   *  (ippure.com). Read-only: no gateway config is changed. */
  async queryMihomoIpPurity(): Promise<MihomoIpPurityResult> {
    const res = await fetch('/api/admin/proxy/mihomo/ip-purity', { method: 'POST' });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw mihomoError(json, res.status);
    const result = (json as { result?: unknown }).result;
    if (!result || typeof result !== 'object') {
      throw mihomoError({ message: 'invalid IP purity response' }, 502);
    }
    return result as MihomoIpPurityResult;
  },

  async getTierPools(): Promise<TierPoolsResponse> {
    const res = await fetch('/api/admin/tier-pools');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  },

  /** Ephemeral pool preview computed from (unsaved) tier-policy form state. */
  async previewTierPools(tiers: unknown): Promise<TierPoolsResponse> {
    const res = await fetch('/api/admin/tier-pools/preview', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tiers }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  },

  /** Live (committed) pool snapshot — the registry's committed member projection after the last applyTierConfigNow. */
  async getLiveTierPools(): Promise<TierPoolsResponse> {
    const res = await fetch('/api/admin/tier-pools/live');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  },

  /** Flips one rung's membership mode. Never writes members: a list already on
   *  disk becomes that rung's manual list, an absent one leaves the rung empty. */
  async setTierMembershipMode(tier: string, mode: 'auto' | 'manual'): Promise<{ status: string; tier: string; membershipMode: 'auto' | 'manual'; membershipModes?: Record<string, 'auto' | 'manual'>; tiers?: unknown }> {
    const res = await fetch('/api/admin/tiers/membership-mode', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tier, mode }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  },

  async recomputeTierPools(): Promise<{ status: string; membershipModes?: Record<string, 'auto' | 'manual'> }> {
    const res = await fetch('/api/admin/tiers/recompute', { method: 'POST' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  },

  /** Dry-run validation of a DRAFT tiers config (non-blocking warnings: overlap / orphan). */
  async checkTiers(tiers: unknown): Promise<{ status: string; warnings: TierCheckWarning[] }> {
    const res = await fetch('/api/admin/tiers/check', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tiers }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  },

  async getCombos(): Promise<CombosResponse> {
    const res = await fetch('/api/admin/combos');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  },

  /** One-shot combo end-to-end test — a REAL minimal completion through the
   * production pipeline (burns quota, lands in logs). 4xx preconditions
   * (combo_inactive) throw OcApiError with the reasonCode for local
   * composition; a failed test itself answers 200 with ok:false results. */
  async testCombo(id: string): Promise<ComboTestResult> {
    const res = await fetch(`/api/admin/combos/${encodeURIComponent(id)}/test`, { method: 'POST' });
    if (!res.ok) {
      const e: any = await res.json().catch(() => ({}));
      throw new OcApiError(
        e?.error || e?.message || `HTTP ${res.status}`,
        typeof e?.reasonCode === 'string' ? e.reasonCode : undefined,
        e
      );
    }
    return res.json();
  },

  /** One-shot tier end-to-end test — a REAL minimal completion pinned to the
   * tier via the auto-<tier> virtual entry, the same force_tier path a
   * client's request takes (burns quota, lands in logs). Unknown tier names
   * throw OcApiError with the reasonCode; a failed test answers 200 with
   * ok:false results. */
  async testTier(tier: string): Promise<TierTestResult> {
    const res = await fetch(`/api/admin/tiers/${encodeURIComponent(tier)}/test`, { method: 'POST' });
    if (!res.ok) {
      const e: any = await res.json().catch(() => ({}));
      throw new OcApiError(
        e?.error || e?.message || `HTTP ${res.status}`,
        typeof e?.reasonCode === 'string' ? e.reasonCode : undefined,
        e
      );
    }
    return res.json();
  },

  /** OpenCode agent inventory (built-ins + agent/*.md + global config node). */
  async listOpencodeAgents(): Promise<OpenCodeAgentView[]> {
    const res = await fetch('/api/admin/client/opencode/agents');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const json = await res.json();
    return json.agents || [];
  },

  /** Per-client form memory saved in the ACTIVE environment's config —
   *  survives reloads, restarts and teardown. */
  async getClientProfileMemory(): Promise<Record<string, ClientProfileMemoryEntry>> {
    const cfg = await this.getConfig();
    return cfg.clientProfileMemory || {};
  },

  async saveClientProfileMemory(memory: Record<string, ClientProfileMemoryEntry>): Promise<{ status: string; message: string }> {
    return this.saveConfig({ clientProfileMemory: memory });
  },

  /**
   * Token usage aggregates: windowed totals + per-API-key rows. Optional
   * `sinceMs` (inclusive lower bound on `trace.timestamp`, epoch ms) narrows
   * the window; `undefined` covers the whole in-memory trace ring.
   */
  async getUsageStats(
    sinceMs?: number,
    bucketMs?: number,
    options?: {
      untilMs?: number;
      groupBy?: UsageGroupBy;
      seriesBy?: UsageGroupBy;
      tzOffsetMin?: number;
      filters?: UsageFilters;
    },
  ): Promise<UsageStatsResponse> {
    const params: string[] = [];
    if (sinceMs !== undefined) params.push(`since=${Math.floor(sinceMs)}`);
    if (options?.untilMs !== undefined) params.push(`until=${Math.floor(options.untilMs)}`);
    if (bucketMs !== undefined && bucketMs > 0) params.push(`bucketMs=${Math.floor(bucketMs)}`);
    if (options?.groupBy) params.push(`groupBy=${encodeURIComponent(options.groupBy)}`);
    if (options?.seriesBy) params.push(`seriesBy=${encodeURIComponent(options.seriesBy)}`);
    if (options?.tzOffsetMin !== undefined) params.push(`tzOffsetMin=${Math.trunc(options.tzOffsetMin)}`);
    for (const [key, value] of Object.entries(options?.filters ?? {})) {
      if (value !== undefined && value !== '') params.push(`${encodeURIComponent(key)}=${encodeURIComponent(value)}`);
    }
    const qs = params.length > 0 ? `?${params.join('&')}` : '';
    const res = await fetch(`/api/admin/usage${qs}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  },

  async getUsageHeatmap(options?: {
    days?: number;
    tzOffsetMin?: number;
    filters?: UsageFilters;
  }): Promise<UsageHeatmapResponse> {
    const params: string[] = [];
    if (options?.days !== undefined) params.push(`days=${Math.trunc(options.days)}`);
    const tz = options?.tzOffsetMin ?? new Date().getTimezoneOffset();
    params.push(`tzOffsetMin=${Math.trunc(tz)}`);
    for (const [key, value] of Object.entries(options?.filters ?? {})) {
      if (value !== undefined && value !== '') params.push(`${encodeURIComponent(key)}=${encodeURIComponent(value)}`);
    }
    const qs = params.length > 0 ? `?${params.join('&')}` : '';
    const res = await fetch(`/api/admin/usage/heatmap${qs}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  },

  async getRawYaml(): Promise<{ status: string; yaml: string; path?: string }> {
    const res = await fetch('/api/admin/config/raw');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  },

  async saveRawYaml(yaml: string): Promise<{ status: string; message: string }> {
    const res = await fetch('/api/admin/config/raw', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ yaml }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.message || `HTTP ${res.status}`);
    }
    return res.json();
  },

  async toggleClient(
    client: string,
    action: 'setup' | 'teardown',
    payload?: {
      models?: Record<string, string>;
      apiKey?: string;
      contextWindow?: number;
      extraModels?: string[];
      /** Follow mode: the virtual tier subset (auto/lite/plus/pro/ultra) the selected key's policy admits. */
      virtualModels?: string[];
      /** Manual agent bindings (opencode): agent name → modelRef. */
      agentModels?: Record<string, string>;
      /** Family adapters (JetBrains): act on ONE product (`intellij-idea`, `goland`, …); absent = all. */
      product?: string;
      /** The operator was told the client is running and chose to proceed anyway. */
      acknowledgeRunning?: boolean;
      /** Console form mode — stamped into clientProfileMemory after success. */
      modelMode?: 'default' | 'custom' | 'follow';
      /** Selected apiKeys[].id — stamped with modelMode; never the plaintext secret. */
      apiKeyId?: string;
    }
  ): Promise<{ status: string; message: string; warnings?: ClientActionWarning[]; secretStoragePending?: boolean }> {
    const res = await fetch(`/api/admin/client/${client}/${action}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload || {}),
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      // reasonCode/params ride along for console i18n mapping (clients page);
      // the raw message stays the fallback for unknown codes.
      const err = new Error(body.message || `HTTP ${res.status}`) as Error & { reasonCode?: string; params?: Record<string, string> };
      err.reasonCode = body.reasonCode;
      err.params = body.params;
      throw err;
    }
    return res.json();
  },

  async getFollowCatalogSyncState(): Promise<FollowCatalogSyncState> {
    const res = await fetch('/api/admin/clients/follow-catalog-sync');
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(body.message || `HTTP ${res.status}`);
    }
    const body = await res.json();
    return {
      enabled: body.enabled !== false,
      pending: Array.isArray(body.pending) ? body.pending : [],
      failed: Array.isArray(body.failed) ? body.failed : [],
      issues: Array.isArray(body.issues) ? body.issues : [],
      ...(body.lastRun ? { lastRun: body.lastRun } : {}),
    };
  },

  async retryFollowCatalogSync(opts?: {
    acknowledgeRunning?: boolean;
  }): Promise<FollowCatalogSyncRun & { status: string }> {
    const res = await fetch('/api/admin/clients/follow-catalog-sync/retry', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(opts || {}),
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(body.message || `HTTP ${res.status}`);
    }
    return res.json();
  },

  /** Smart slot assignment: the backend runs ONE decider-model chat call over
   *  frontend-supplied targets/candidates (console drafts are the truth) and
   *  returns slot → model-id assignments. Pure decision service — nothing is
   *  persisted; the caller applies the result to its own draft state. */
  async smartAssignClient(
    client: string,
    payload: {
      deciderModel: string;
      targets: { key: string; label?: string; role?: string; current?: string }[];
      /** Plain ids, or `{ id, note }` — the note contextualizes (e.g. the model
       *  caller-supplied context) but only `id` is a legal assignment. */
      candidates: (string | { id: string; note?: string })[];
    }
  ): Promise<{ status: string; resolved?: string; assignments: Record<string, string> }> {
    const res = await fetch(`/api/admin/client/${client}/smart-assign`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.message || `HTTP ${res.status}`);
    }
    return res.json();
  },

  /** Combo auto-create: ask a decider model for a complete new partition of
   *  the physical catalog. The backend validates the ids and answers only; the
   *  caller replaces its own preview draft and persists nothing here. */
  async suggestComboGroups(
    deciderModel: string,
    models: { id: string; name?: string; provider?: string }[],
  ): Promise<{ status: string; resolved?: string; groups: { label: string; members: string[] }[] }> {
    const res = await fetch('/api/admin/combos/suggest-groups', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deciderModel, models }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.message || `HTTP ${res.status}`);
    }
    return res.json();
  },

  /** Which PHYSICAL model a decider pick actually answers with, plus the WHOLE
   *  ordered candidate chain a decision call walks (registered id / combo members
   *  in config order / tier alias → decision-surface pool / `auto` →
   *  systemone.defaultModel, which may itself name a combo or a tier). Costs nothing
   *  (never advances a combo rotation
   *  slot); the picker uses it to show the resolution instead of making the
   *  operator guess. `available` is the breaker read that ORDERS the chain — a
   *  false candidate is tried last, never dropped. */
  async resolveDecider(model: string): Promise<DeciderResolution | null> {
    const res = await fetch(`/api/admin/decider/resolve?model=${encodeURIComponent(model)}`);
    if (!res.ok) return null;
    const json = await res.json().catch(() => null);
    if (!json?.resolved) return null;
    const candidates: DeciderCandidate[] = Array.isArray(json.candidates)
      ? json.candidates.map((c: { id?: string; available?: boolean }) => ({
          id: String(c?.id ?? ''),
          available: c?.available !== false,
        }))
      : [{ id: json.resolved, available: true }];
    return { model: json.model, resolved: json.resolved, candidates };
  },

  /** All models the gateway can route to: virtual (auto/lite/plus/pro/ultra), combos,
   *  registered models and variant exposures — `kind` tags which one each id is ('auto' = the bare auto alias, 'tier' = the bare tier aliases).
   *  `tiers` = the full membership set (a model may belong to several tiers).
   *  `efforts` = declared thinking levels (registered/variant rows only); `[]`
   *  means the model has no explicit level control. Any level written into a config
   *  field must come from this list — the pipeline clamps everything else.
   *  `wire` = the model's resolved upstream wire (registered/variant rows only):
   *  'systemone' means a decision-wire model that NO chat surface can address.
   *  Reads the console endpoint — /v1/models requires a key like every surface. */
  async listGatewayModels(): Promise<GatewayModelRow[]> {
    const res = await fetch('/api/admin/gateway-models');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const json = await res.json();
    return (json?.models || []).map((m: any) => {
      const rawHint = m.comboHint;
      const match = rawHint?.match;
      const comboHint =
        rawHint && typeof rawHint.id === 'string' && rawHint.id.trim() !== ''
        && (match === 'canonical' || match === 'id' || match === 'name')
          ? {
              id: rawHint.id,
              label: typeof rawHint.label === 'string' && rawHint.label.trim() !== '' ? rawHint.label : rawHint.id,
              family: typeof rawHint.family === 'string' && rawHint.family.trim() !== '' ? rawHint.family : rawHint.id,
              match: match as 'canonical' | 'id' | 'name',
            }
          : undefined;
      return {
        id: m.id,
        owned_by: m.owned_by || '',
        name: typeof m.name === 'string' && m.name.trim() !== '' ? m.name : undefined,
        tiers: Array.isArray(m.tiers) ? m.tiers : [],
        kind: m.kind || undefined,
        members: typeof m.members === 'number' ? m.members : undefined,
        wire: typeof m.wire === 'string' ? m.wire : undefined,
        efforts: Array.isArray(m.efforts) ? m.efforts.filter((e: unknown): e is string => typeof e === 'string') : undefined,
        ...(comboHint ? { comboHint } : {}),
      };
    });
  },

  async resetBreakers(model?: string): Promise<{ status: string; message?: string; resetCount?: number }> {
    const res = await fetch('/api/admin/health/circuit-breakers/reset', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(model ? { model } : {}),
    });
    const json: any = await res.json().catch(() => ({}));
    // A model-scope reset with zero matching tuples answers 404 (same contract
    // as the scoped route); surface `resetCount: 0` instead of throwing so the
    // caller keeps its "nothing to reset" branch.
    if (!res.ok && res.status !== 404) {
      throw new Error(json?.message || json?.error || `HTTP ${res.status}`);
    }
    return json;
  },

  async tripBreaker(
    model: string,
    options?: { reason?: string; cooldownMs?: number }
  ): Promise<{ status: string; message?: string }> {
    const res = await fetch('/api/admin/health/circuit-breakers/trip', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, ...options }),
    });
    return res.json();
  },

  /**
   * Scope-aware trip for 'model_credential' / 'provider_credential' / 'provider'. Deliberately NOT
   * routed through tripBreaker(): the legacy 'model' scope keeps its exact
   * body and its legacy non-throwing reply handling. Unlike the model scope,
   * a scoped trip with nothing to take down answers 400 — thrown here
   * so the console reports it as a failure instead of a fake success.
   */
  async tripBreakersScoped(
    scope: Exclude<BreakerTripScope, 'model'>,
    target: { model?: string; credential?: string; provider?: string; reason?: string; cooldownMs?: number }
  ): Promise<BreakerScopeResponse> {
    return postBreakerScope('/api/admin/health/circuit-breakers/trip', { scope, ...target });
  },

  /**
   * Provider-credential/model_credential/provider reset. Resetting a provider credential
   * never lifts its SUSPECT flag (administrative state — see clearSuspectCredential below).
   */
  async resetBreakersScoped(
    scope: Exclude<BreakerTripScope, 'model'>,
    target: { model?: string; credential?: string; provider?: string }
  ): Promise<BreakerScopeResponse> {
    return postBreakerScope('/api/admin/health/circuit-breakers/reset', { scope, ...target }, { allowNotFound: true });
  },

  /**
   * Explicit admin door for a SUSPECT credential (body
   * {provider, credential}; `credential` is the keyHash prefix). `cleared:false`
   * means the flag was already absent — a no-op, not an error.
   */
  async clearSuspectCredential(providerId: string, credential: string): Promise<SuspectCredentialClearResponse> {
    const res = await fetch('/api/admin/health/suspect-credentials/clear', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: providerId, credential }),
    });
    if (!res.ok) {
      const e: any = await res.json().catch(() => ({}));
      throw new Error(e?.message || e?.error || `HTTP ${res.status}`);
    }
    return res.json();
  },

  async restartGateway(): Promise<{ status: string; message?: string }> {
    const res = await fetch('/api/admin/restart', { method: 'POST' });
    return res.json();
  },

  /* ─── Environments (book-sets) ─────────────────────────────────────────── */

  async getEnvironments(): Promise<EnvironmentsListResponse> {
    const res = await fetch('/api/admin/environments');
    if (!res.ok) await throwEnvFor(res);
    return res.json();
  },

  /** POST /api/admin/environments — 400 invalid name / 409 duplicate (case-insensitive). */
  async createEnvironment(body: {
    name: string;
    type?: AdminEnvType;
    template: AdminEnvTemplate;
    description?: string;
  }): Promise<{ status: string; env: AdminEnvironment }> {
    const res = await fetch('/api/admin/environments', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!res.ok) await throwEnvFor(res);
    return res.json();
  },

  /** PATCH .../:name — body carries `name` (rename) and/or `description`. */
  async updateEnvironment(
    name: string,
    body: { name?: string; description?: string | null },
  ): Promise<{ status: string; env: { name: string; meta: AdminEnvMeta | null; configPath: string } }> {
    const res = await fetch(`/api/admin/environments/${encodeURIComponent(name)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!res.ok) await throwEnvFor(res);
    return res.json();
  },

  /** DELETE .../:name — the backend refuses without confirm:true (moves to envs/.trash). */
  async deleteEnvironment(name: string): Promise<{ status: string; name: string; trashPath: string }> {
    const res = await fetch(`/api/admin/environments/${encodeURIComponent(name)}`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ confirm: true }),
    });
    if (!res.ok) await throwEnvFor(res);
    return res.json();
  },

  /** POST .../:name/reset — sandbox environments only, never the running one. */
  async resetEnvironment(name: string): Promise<{ status: string; name: string }> {
    const res = await fetch(`/api/admin/environments/${encodeURIComponent(name)}/reset`, {
      method: 'POST',
    });
    if (!res.ok) await throwEnvFor(res);
    return res.json();
  },

  /**
   * POST .../:name/switch — writes the next-boot pointer and hands over to a
   * replacement process. `newPort` is present when the target env's config
   * listens somewhere else than this gateway does.
   */
  async switchEnvironment(name: string): Promise<EnvSwitchResult> {
    const res = await fetch(`/api/admin/environments/${encodeURIComponent(name)}/switch`, {
      method: 'POST',
    });
    if (!res.ok) await throwEnvFor(res);
    return res.json();
  },

  /**
   * GET .../:name/export — request parts for the archive. The console streams
   * the response itself (progress + native save picker), so it takes the URL
   * and headers; the server normally picks the filename via Content-Disposition
   * and `fallbackName` covers a header-less response (encrypted and plaintext
   * archives share ONE suffix — encryption is a property of the bytes).
   * `includePayload` selects a subset of the payload files (comma-joined
   * `?include=`); absent = every payload file that exists.
   * `encrypt` + `password` request a password-encrypted archive — the
   * password travels ONLY in the x-ocr-archive-password header, never the
   * query (access logs record URLs).
   */
  environmentExportRequest(
    name: string,
    opts: { includeSecrets: boolean; includePayload?: string[]; encrypt?: boolean; password?: string }
  ): { url: string; headers: Record<string, string>; fallbackName: string } {
    const qs = new URLSearchParams({ secrets: opts.includeSecrets ? 'include' : 'redact' });
    if (opts.includePayload && opts.includePayload.length > 0) qs.set('include', opts.includePayload.join(','));
    if (opts.encrypt) qs.set('encrypt', '1');
    const headers: Record<string, string> = {};
    if (opts.encrypt && opts.password) headers['x-ocr-archive-password'] = opts.password;
    const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    return {
      url: `/api/admin/environments/${encodeURIComponent(name)}/export?${qs.toString()}`,
      headers,
      fallbackName: `${name}-${stamp}${ENV_ARCHIVE_SUFFIX}`,
    };
  },

  /**
   * POST .../import?name=<name>&mode=create|replace — uploads the archive
   * bytes BLIND: whether the body needs a password is decided by the backend,
   * never sniffed client-side. An encrypted body without the
   * x-ocr-archive-password header answers 400 "Archive is encrypted …", and
   * only then the caller supplies `opts.password`. create (default) always
   * makes a NEW environment (collision → 409 + `suggestion`); replace
   * restores over an EXISTING env (old content moves to envs/.trash first —
   * recoverable; the bootstrap default and the RUNNING env are refused
   * server-side).
   */
  async importEnvironment(
    file: File,
    name: string,
    opts: { password?: string; mode?: 'create' | 'replace' } = {}
  ): Promise<{ status: string; env: AdminEnvironment }> {
    const qs = new URLSearchParams({ name });
    if (opts.mode === 'replace') qs.set('mode', 'replace');
    const headers: Record<string, string> = { 'Content-Type': 'application/zip' };
    if (opts.password) headers['x-ocr-archive-password'] = opts.password;
    const res = await fetch(`/api/admin/environments/import?${qs.toString()}`, {
      method: 'POST',
      headers,
      body: file,
    });
    if (!res.ok) await throwEnvFor(res);
    return res.json();
  },

  async getSessions(
    options: {
      limit?: number;
      offset?: number;
      q?: string;
      apiKey?: string;
      client?: string;
      tier?: string;
      hideInternal?: boolean;
      hideOneShot?: boolean;
      hideSubagents?: boolean;
      hasChildren?: boolean;
      /** Recency-window cutoff (epoch ms): only sessions active at/after it. */
      activeAfter?: number;
    } = {}
  ): Promise<{ sessions: SessionRecord[]; total: number; clientFamilies: { id: string; label: string }[] }> {
    const { limit, offset = 0, q, apiKey, client, tier, hideInternal = true, hideOneShot = false, hideSubagents = false, hasChildren = false, activeAfter } = options;
    const qs = new URLSearchParams();
    if (limit !== undefined) qs.set('limit', String(limit));
    qs.set('offset', String(offset));
    if (q) qs.set('q', q);
    if (apiKey) qs.set('apiKey', apiKey);
    if (client) qs.set('client', client);
    if (tier) qs.set('tier', tier);
    // Backend default hides internal rows; send '0' explicitly to include them.
    qs.set('hideInternal', hideInternal ? '1' : '0');
    // Genuine one-shot conversations: the BACKEND default shows them and only
    // an explicit '1' filters — a console display choice, never an API-wide
    // hiding rule. Utility/helper calls never mint a session, so this flag no
    // longer filters them (ADR-0002 §1).
    if (hideOneShot) qs.set('hideOneShot', '1');
    if (hideSubagents) qs.set('hideSubagents', '1');
    if (hasChildren) qs.set('hasChildren', '1');
    if (activeAfter) qs.set('activeAfter', String(activeAfter));
    const res = await fetch(`/api/admin/sessions?${qs.toString()}`);
    if (!res.ok) return { sessions: [], total: 0, clientFamilies: [] };
    const json = await res.json();
    // /api/admin/sessions responds { object, total, limit?, offset, data }
    return { sessions: json.data || [], total: json.total || 0, clientFamilies: json.clientFamilies || [] };
  },

  /**
   * Every filtered session as a minimal summary (chronology rail source). Same
   * selectors as {@link getSessions} but no `limit`/`offset`: the backend
   * `?summary=1` branch skips pagination and projects only the rail's display
   * fields. The returned order is `lastActiveAt` desc, identical to the paged
   * route, so a summary's index → page math is exact.
   */
  async getSessionSummaries(
    options: {
      q?: string;
      apiKey?: string;
      client?: string;
      tier?: string;
      hideInternal?: boolean;
      hideOneShot?: boolean;
      hideSubagents?: boolean;
      hasChildren?: boolean;
      activeAfter?: number;
    } = {}
  ): Promise<{ summaries: SessionSummary[]; total: number }> {
    const { q, apiKey, client, tier, hideInternal = true, hideOneShot = false, hideSubagents = false, hasChildren = false, activeAfter } = options;
    const qs = new URLSearchParams({ summary: '1' });
    qs.set('offset', '0');
    if (q) qs.set('q', q);
    if (apiKey) qs.set('apiKey', apiKey);
    if (client) qs.set('client', client);
    if (tier) qs.set('tier', tier);
    qs.set('hideInternal', hideInternal ? '1' : '0');
    if (hideOneShot) qs.set('hideOneShot', '1');
    if (hideSubagents) qs.set('hideSubagents', '1');
    if (hasChildren) qs.set('hasChildren', '1');
    if (activeAfter) qs.set('activeAfter', String(activeAfter));
    const res = await fetch(`/api/admin/sessions?${qs.toString()}`);
    if (!res.ok) return { summaries: [], total: 0 };
    const json = await res.json();
    return { summaries: json.summaries || [], total: json.total || 0 };
  },

  /** Full chronological trajectory of one session — source for the switch timeline. */
  async getSessionTraces(sessionId: string): Promise<TraceRecord[]> {
    const res = await fetch(`/api/admin/sessions/${encodeURIComponent(sessionId)}/traces`);
    if (!res.ok) return [];
    const json = await res.json();
    // /api/admin/sessions/:id/traces responds { object, sessionId, total, data }
    return json.data || [];
  },

  /**
   * Message-level tree of a stored session (ADR-0038 §8).
   *
   * `null` means "this session genuinely has no transcript" — a 404, which is
   * NORMAL because the plane is opt-in and pre-snapshot sessions never recorded
   * one. Any OTHER failure (500, malformed body, network) is rethrown: swallowing
   * it as `null` would render a broken gateway as "no transcript", which reads as
   * "nothing was recorded" and tells the operator the wrong thing.
   */
  async getSessionMessageTree(sessionId: string): Promise<SessionMessageTree | null> {
    const res = await fetch(`/api/admin/sessions/${encodeURIComponent(sessionId)}/snapshot/tree`);
    if (res.status === 404) return null;
    if (!res.ok) {
      let detail = `HTTP ${res.status}`;
      try {
        const body = (await res.json()) as { error?: { message?: string } };
        if (body?.error?.message) detail = body.error.message;
      } catch {
        /* non-JSON error body — keep the status */
      }
      throw new Error(detail);
    }
    return (await res.json()) as SessionMessageTree;
  },

  /**
   * Context breakdown of one stored request (`requestId` picks one; omitted =
   * the session's latest stored request). `null` means the session has no
   * snapshot transcript (404) — a NORMAL state when the plane is off or the
   * session predates it. Other failures are rethrown.
   */
  async getSessionContext(sessionId: string, requestId?: string): Promise<SessionContextBreakdown | null> {
    const qs = requestId ? `?requestId=${encodeURIComponent(requestId)}` : '';
    const res = await fetch(`/api/admin/sessions/${encodeURIComponent(sessionId)}/context${qs}`);
    if (res.status === 404) return null;
    if (!res.ok) {
      let detail = `HTTP ${res.status}`;
      try {
        const body = (await res.json()) as { error?: { message?: string } };
        if (body?.error?.message) detail = body.error.message;
      } catch {
        /* non-JSON error body — keep the status */
      }
      throw new Error(detail);
    }
    return (await res.json()) as SessionContextBreakdown;
  },

  /** Preview a conversation handoff to another client (ADR-0039). */
  async previewSessionHandoff(
    sessionId: string,
    target: SessionHandoffTarget,
    workingDir?: string
  ): Promise<SessionHandoffPreview> {
    const qs = new URLSearchParams({ target });
    if (workingDir) qs.set('workingDir', workingDir);
    const res = await fetch(`/api/admin/sessions/${encodeURIComponent(sessionId)}/handoff/preview?${qs.toString()}`);
    const json = await res.json();
    if (!res.ok) throw new Error(json?.error?.message || `preview failed (${res.status})`);
    return json as SessionHandoffPreview;
  },

  /** Migrate a session into another client as a NEW session (ADR-0039). */
  async migrateSession(
    sessionId: string,
    body: { target: SessionHandoffTarget; workingDir: string; mode?: SessionHandoffMode; model?: string; agentDir?: string }
  ): Promise<SessionHandoffResult> {
    const res = await fetch(`/api/admin/sessions/${encodeURIComponent(sessionId)}/handoff`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const json = await res.json();
    if (!res.ok) throw new Error(json?.error?.message || `migration failed (${res.status})`);
    return json as SessionHandoffResult;
  },

  /** Download URL of a session transcript as a client session JSONL (ADR-0039). */
  sessionJsonlExportUrl(
    sessionId: string,
    target: SessionHandoffExportTarget,
    workingDir: string,
    mode: SessionHandoffMode = 'fork',
    model?: string
  ): string {
    const qs = new URLSearchParams({ target, workingDir, mode });
    if (model) qs.set('model', model);
    return `/api/admin/sessions/${encodeURIComponent(sessionId)}/handoff/export?${qs.toString()}`;
  },

  /**
   * Global trace query scoped to one resolved model id (exact match on the
   * trace's `execution.modelUsed`), optionally narrowed to a time window.
   * Backs the usage page's per-model call list.
   */
  async getTracesByModel(modelId: string, sinceMs?: number, limit = 500, untilMs?: number): Promise<TraceRecord[]> {
    const qs = new URLSearchParams();
    qs.set('model', modelId);
    if (sinceMs !== undefined) qs.set('since', String(sinceMs));
    if (untilMs !== undefined) qs.set('until', String(untilMs));
    qs.set('limit', String(limit));
    const res = await fetch(`/api/admin/traces?${qs.toString()}`);
    if (!res.ok) return [];
    const json = await res.json();
    // /api/admin/traces responds { object, total, limit, offset, data }
    return json.data || [];
  },

  /**
   * Clear ALL sessions (console maintenance surface — browser pages cannot
   * present API keys, so destructive ops go through /api/admin).
   */
  async clearSessions(): Promise<{ status: string; sessionsCleared?: number; tracesCleared?: number; message?: string }> {
    const res = await fetch('/api/admin/sessions/clear', { method: 'POST' });
    return res.json();
  },

  async sessionDeletionPlan(sessionId: string): Promise<{ ids: string[]; revision: string; conflict: boolean }> {
    const res = await fetch(`/api/admin/sessions/${encodeURIComponent(sessionId)}/deletion-plan`);
    if (!res.ok) throw new Error(res.statusText);
    return res.json();
  },

  /** Delete one session and its whole subagent branch (live state + traces, including reconstructed history). */
  async deleteSession(sessionId: string, revision: string): Promise<{ status: string; message?: string; cascadedSessions?: number }> {
    const res = await fetch(`/api/admin/sessions/${encodeURIComponent(sessionId)}`, { method: 'DELETE', headers: { 'x-ocr-deletion-revision': revision } });
    if (res.status === 409) return { status: 'conflict' };
    return res.json();
  },

  async getLogs(tail = 500, level?: string, q?: string): Promise<LogsResponse> {
    const qs = new URLSearchParams();
    qs.set('tail', String(tail));
    if (level) qs.set('level', level);
    if (q) qs.set('q', q);
    const res = await fetch(`/api/admin/logs?${qs.toString()}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  },

  /** POST /api/admin/logs/clear — back up + truncate ocr.log in place. */
  async clearLogs(): Promise<{
    status: string;
    cleared: boolean;
    exists: boolean;
    size: number;
    sizeBefore?: number;
    backup: string | null;
    warning?: string;
    message?: string;
  }> {
    const res = await fetch('/api/admin/logs/clear', { method: 'POST' });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.message || `HTTP ${res.status}`);
    return data;
  },

  async getApiKeys(): Promise<{ status: string; keys: ApiKeyItem[] }> {
    const res = await fetch('/api/admin/api-keys');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  },

  /** One-shot plaintext reveal for Playground / copy — list endpoint is masked. */
  async revealApiKey(id: string): Promise<{ status: string; id: string; key: string }> {
    const res = await fetch(`/api/admin/api-keys/${encodeURIComponent(id)}/reveal`, { method: 'POST' });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error(data.error || `HTTP ${res.status}`);
    }
    return res.json();
  },

  async createApiKey(payload: {
    name: string;
    key?: string;
    expiresAt?: string;
    description?: string;
    modelAccess?: ApiKeyModelAccess;
    limits?: RateLimitRule[];
  }): Promise<{ success: boolean; data?: ApiKeyItem; error?: string }> {
    const res = await fetch('/api/admin/api-keys', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    return res.json();
  },

  async updateApiKey(
    id: string,
    updates: Partial<Omit<ApiKeyItem, 'modelAccess' | 'limits'>> & {
      modelAccess?: ApiKeyModelAccess | null;
      limits?: RateLimitRule[] | null;
    }
  ): Promise<{ success: boolean; data?: ApiKeyItem; error?: string }> {
    const res = await fetch(`/api/admin/api-keys/${id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(updates),
    });
    return res.json();
  },

  async deleteApiKey(id: string): Promise<{ success: boolean; error?: string }> {
    const res = await fetch(`/api/admin/api-keys/${id}`, { method: 'DELETE' });
    return res.json();
  },

  /** Rate-limiter snapshot — live windows for every active subject. */
  async getRateLimitWindows(): Promise<{ status: string; windows: RateLimitSnapshotEntry[] }> {
    const res = await fetch('/api/admin/ratelimit');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  },

  /**
   * Rate-limiter event log — triggered decisions from both directions,
   * newest first (bounded in-memory ring, repeats coalesce).
   */
  async getRateLimitEvents(): Promise<{ status: string; events: RateLimitEvent[] }> {
    const res = await fetch('/api/admin/ratelimit/events');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  },

  /** Wipe the event ledger (ring + durable mirror). Windows and rules untouched. */
  async clearRateLimitEvents(): Promise<{ status: string; cleared: boolean }> {
    const res = await fetch('/api/admin/ratelimit/events/clear', { method: 'POST' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  },

  /**
   * Reset the live window(s) of ONE subject (optionally one rule label,
   * e.g. "1m/requests") — administrative escape hatch for a stuck budget.
   */
  async resetRateLimitWindows(subject: string, rule?: string): Promise<{ status: string; reset: number }> {
    const res = await fetch('/api/admin/ratelimit/windows/reset', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ subject, ...(rule ? { rule } : {}) }),
    });
    const body = await res.json().catch(() => undefined);
    if (!res.ok) {
      throw new Error(body?.message || `HTTP ${res.status}`);
    }
    return body;
  },

  /**
   * Failure-event ledger — every failed upstream model call (serving pool
   * attempts + decision wire calls), newest first (bounded ring, repeats
   * coalesce). Optional equality filters narrow server-side; the console
   * page loads the whole ring and filters client-side.
   */
  async getFailureEvents(params?: {
    model?: string;
    provider?: string;
    keyHashPrefix?: string;
    errorClass?: string;
    role?: string;
    limit?: number;
  }): Promise<{ status: string; events: FailureEvent[] }> {
    const qs = new URLSearchParams();
    if (params?.model) qs.set('model', params.model);
    if (params?.provider) qs.set('provider', params.provider);
    if (params?.keyHashPrefix) qs.set('keyHashPrefix', params.keyHashPrefix);
    if (params?.errorClass) qs.set('errorClass', params.errorClass);
    if (params?.role) qs.set('role', params.role);
    if (params?.limit !== undefined) qs.set('limit', String(params.limit));
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    const res = await fetch(`/api/admin/failure-events${suffix}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  },

  /** Wipe the failure ledger (ring + durable mirror). Breaker state untouched. */
  async clearFailureEvents(): Promise<{ status: string; cleared: boolean }> {
    const res = await fetch('/api/admin/failure-events/clear', { method: 'POST' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  },

  /** Delete ONE failure event by id (ring + durable mirror die together). */
  async deleteFailureEvent(id: string): Promise<{ status: string; removed: boolean }> {
    const res = await fetch(`/api/admin/failure-events/${encodeURIComponent(id)}`, { method: 'DELETE' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  },

  /** Harness source registry + measured health (ADR-0015 §D6). */
  async harnessSources(): Promise<{ status: string; sources: HarnessSourceView[] }> {
    const res = await fetch('/api/admin/harness/sources');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  },

  /** Harness host catalog with resolved roots and their origin. */
  async harnessHosts(): Promise<{ status: string; hosts: HarnessHostView[] }> {
    const res = await fetch('/api/admin/harness/hosts');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  },

  async listProjects(): Promise<ProjectsResponse> {
    const res = await fetch('/api/admin/projects');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  },

  async createProject(input: { name: string; path: string }): Promise<{ status: 'ok'; project: ProjectItem }> {
    const res = await fetch('/api/admin/projects', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.message || `HTTP ${res.status}`);
    }
    return res.json();
  },

  async updateProject(id: string, input: { name?: string; path?: string }): Promise<{ status: 'ok'; project: ProjectItem }> {
    const res = await fetch(`/api/admin/projects/${encodeURIComponent(id)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.message || `HTTP ${res.status}`);
    }
    return res.json();
  },

  async deleteProject(id: string): Promise<{ status: 'ok' }> {
    const res = await fetch(`/api/admin/projects/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.message || `HTTP ${res.status}`);
    }
    return res.json();
  },

  async setActiveProject(id: string | null): Promise<{ status: 'ok'; activeId: string | null }> {
    const res = await fetch('/api/admin/projects/active', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.message || `HTTP ${res.status}`);
    }
    return res.json();
  },

  async validateProjectPath(pathStr: string): Promise<{ status: 'ok'; resolved: string }> {
    const res = await fetch('/api/admin/projects/validate-path', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: pathStr }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.message || `HTTP ${res.status}`);
    }
    return res.json();
  },

  /** Linked checkouts of the project's repository, derived live (never stored). */
  async listWorktrees(projectId: string): Promise<WorktreesResponse> {
    const res = await fetch(`/api/admin/projects/${encodeURIComponent(projectId)}/worktrees`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  },

  async listProjectBranches(projectId: string): Promise<{ status: 'ok'; branches: ProjectBranchItem[] }> {
    const res = await fetch(`/api/admin/projects/${encodeURIComponent(projectId)}/branches`);
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.message || `HTTP ${res.status}`);
    }
    return res.json();
  },

  async createWorktree(
    projectId: string,
    input: { path: string; branch: string; createBranch?: boolean; baseRef?: string }
  ): Promise<WorktreeItem[]> {
    const res = await fetch(`/api/admin/projects/${encodeURIComponent(projectId)}/worktrees`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.message || `HTTP ${res.status}`);
    }
    const data = await res.json();
    return data.worktrees ?? [];
  },

  /** Remove a linked worktree; a dirty checkout throws with `code: 'dirty'` unless forced. */
  async removeWorktree(projectId: string, input: { path: string; force?: boolean }): Promise<WorktreeItem[]> {
    const res = await fetch(`/api/admin/projects/${encodeURIComponent(projectId)}/worktrees`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      const e = new Error(err.message || `HTTP ${res.status}`) as Error & { code?: string };
      e.code = typeof err.code === 'string' ? err.code : undefined;
      throw e;
    }
    const data = await res.json();
    return data.worktrees ?? [];
  },

  async pruneWorktrees(projectId: string): Promise<WorktreeItem[]> {
    const res = await fetch(`/api/admin/projects/${encodeURIComponent(projectId)}/worktrees/prune`, { method: 'POST' });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.message || `HTTP ${res.status}`);
    }
    const data = await res.json();
    return data.worktrees ?? [];
  },

  async setWorktreeLock(projectId: string, input: { path: string; locked: boolean }): Promise<WorktreeItem[]> {
    const res = await fetch(`/api/admin/projects/${encodeURIComponent(projectId)}/worktrees/lock`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.message || `HTTP ${res.status}`);
    }
    const data = await res.json();
    return data.worktrees ?? [];
  },

  /**
   * Installed artifacts + untracked directories, reconciled per copy. With `projectId` /
   * `projectRoot`, the scan resolves PROJECT-scope roots against that workspace instead of the
   * gateway cwd — the same re-scan `/plan` does, so the project tab lists what that workspace holds.
   */
  async harnessInventory(params?: { projectId?: string; projectRoot?: string }): Promise<HarnessInventoryResponse> {
    const search = new URLSearchParams();
    if (params?.projectId) search.set('projectId', params.projectId);
    if (params?.projectRoot) search.set('projectRoot', params.projectRoot);
    const qs = search.toString();
    const res = await fetch(`/api/admin/harness/inventory${qs ? `?${qs}` : ''}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  },

  /** Live MCP status from each runtime that exposes one. Unknown hosts are absent, never assumed. */
  async harnessMcpRuntime(): Promise<McpRuntimeReport> {
    const res = await fetch('/api/admin/harness/mcp/runtime');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  },

  /**
   * Test the DSN builder's current values. PostgreSQL and MySQL/MariaDB log in for real
   * (`select 1` / `ping`) and answer a verdict code; every other scheme gets a TCP dial. The
   * credential goes to the local admin route for this one request — never logged, never echoed
   * (ADR-0015 §D11).
   */
  async harnessMcpDsnProbe(input: {
    driver: string;
    host: string;
    port: number;
    user: string;
    password: string;
    database: string;
    params: Record<string, string>;
  }): Promise<{
    status: string;
    target: string;
    engine: 'postgres' | 'mysql' | null;
    reachable: boolean;
    verified: boolean;
    code: string;
    message?: string;
  }> {
    const res = await fetch('/api/admin/harness/mcp/dsn-probe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
    const data = await res.json();
    if (!res.ok) {
      const err = new Error(data?.message || `HTTP ${res.status}`) as Error & { code?: string };
      err.code = data?.code;
      throw err;
    }
    return data;
  },

  /** Dry-run a maintenance action (only `remove` exists today). Writes nothing. */
  async harnessPlan(body: {
    action: 'remove';
    /** Project whose roots resolve `project`-scope copies; absent = the gateway cwd. */
    projectId?: string;
    /** The workspace the project view is scoped to — main space or a linked worktree. */
    projectRoot?: string;
    items: {
      artifactId: string | null;
      copies: { scope: 'global' | 'project'; host: string; path: string }[];
      /** A discovered row's own record; authoritative over `copies` when present. */
      removal?: HarnessDiscoveredArtifact['removal'];
    }[];
  }): Promise<{ status: string; plan: HarnessRemovePlan }> {
    const res = await fetch('/api/admin/harness/plan', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data?.message || `HTTP ${res.status}`);
    return data;
  },

  /** Marketplace browse — normalized across sources; unavailable sources throw with a reason. */
  async harnessBrowse(params: {
    source?: string;
    q?: string;
    limit?: number;
    harness?: string;
    /** The market axis being browsed — a source serving several axes (npm) forks its default
     *  query and row install kind on it. */
    kind?: 'skill' | 'mcp' | 'plugin';
    /** 1-based page; the backend clamps a nonsense value to the first page. */
    page?: number;
    /** One of the source's declared `sorts`; the backend drops an order it cannot serve. */
    sort?: string;
    /** Ask the source again: the backend drops this source's 60 s browse cache before reading, so
     *  the answer is a new upstream call rather than a cached window. */
    refresh?: boolean;
  }): Promise<{
    status: string;
    source: string;
    /** The page the backend actually answered (echoed, never inferred). */
    page: number;
    items: HarnessMarketItem[];
    /** Another page exists for this query — the only honest "next" signal, because a source may
     *  report no total at all. */
    hasMore: boolean;
    /** Rows the source reports for this query, when it reports one (drives the page count). */
    total?: number;
    /**
     * What `total` counts. `window` = the reachable slice only (skills.sh ships 600 of a 9 911-skill
     * board and caps every search at 200), so the pager must keep the number for its page buttons but
     * never print it as the catalog's size.
     */
    totalScope?: 'catalog' | 'window';
    /** English fallback copy for `noteCode` (the console localizes the code it knows). */
    note?: string;
    /** Opaque note identity — the console maps it to its own translation table. */
    noteCode?: string;
    noteParams?: Record<string, string>;
  }> {
    const search = new URLSearchParams();
    if (params.source) search.set('source', params.source);
    if (params.q) search.set('q', params.q);
    if (params.limit) search.set('limit', String(params.limit));
    if (params.harness) search.set('harness', params.harness);
    if (params.kind) search.set('kind', params.kind);
    if (params.page && params.page > 1) search.set('page', String(params.page));
    if (params.sort) search.set('sort', params.sort);
    if (params.refresh) search.set('refresh', '1');
    const res = await fetch(`/api/admin/harness/browse?${search.toString()}`);
    const data = await res.json();
    if (!res.ok) {
      const error = new Error(data?.message || `HTTP ${res.status}`) as Error & {
        code?: string;
        /** Why it failed, in the backend's translatable vocabulary (`harness.browseError.*`). */
        reason?: string;
        reasonParams?: Record<string, string>;
      };
      error.code = data?.code;
      error.reason = data?.reason;
      error.reasonParams = data?.reasonParams;
      throw error;
    }
    return data;
  },

  /**
   * On-demand GitHub stars for the repositories the market is showing.
   *
   * Separate from `harnessBrowse` on purpose: a browse must never spend the operator's GitHub quota
   * unasked. The backend batches several `repo:` qualifiers per request and caches the answer, so a
   * repeated click (or a page turn back) is free. Repositories GitHub does not index come back in
   * `missing`.
   *
   * `cachedOnly` answers from the backend cache with the network removed: the console calls it as a
   * page renders, so a count this gateway resolved minutes ago appears WITHOUT a click, and a miss
   * stays a miss (no upstream request, nothing to spend).
   */
  async harnessMarketStars(
    repos: string[],
    options?: { cachedOnly?: boolean }
  ): Promise<{
    status: string;
    /** `owner/repo` (lowercase) → star count. */
    stars: Record<string, number>;
    /** Requested repositories the answer did not cover. */
    missing: string[];
    /** How many were already cached — a click that spent nothing. */
    cached: number;
  }> {
    const res = await fetch('/api/admin/harness/market/stars', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(options?.cachedOnly ? { repos, cachedOnly: true } : { repos }),
    });
    const data = await res.json();
    if (!res.ok) {
      const error = new Error(data?.message || `HTTP ${res.status}`) as Error & {
        code?: string;
        reason?: string;
        reasonParams?: Record<string, string>;
      };
      error.code = data?.code;
      error.reason = data?.reason;
      error.reasonParams = data?.reasonParams;
      throw error;
    }
    return data;
  },

  /**
   * Market-row detail — the long-form half of a browse answer (README, licence, version).
   *
   * Reads ONE row's declared identity (`npm:<name>` key and/or `owner/repo`); never a URL, so this
   * cannot be used as a generic proxy. A row with nothing readable still answers (`readFrom: 'none'`)
   * because the dialog is built on the fields the browse answer already carried.
   */
  async harnessDetail(params: {
    source?: string;
    channel?: string;
    key?: string;
    repo?: string;
    /** Console language: the backend prefers the README's own localized edition and reports
     *  `readmeLang`, so an already-localized page is shown instead of translated. */
    lang?: Lang;
  }): Promise<{
    status: string;
    source: string;
    detail: HarnessMarketDetail;
  }> {
    const search = new URLSearchParams();
    if (params.channel) search.set('channel', params.channel);
    else if (params.source) search.set('source', params.source);
    if (params.key) search.set('key', params.key);
    if (params.repo) search.set('repo', params.repo);
    if (params.lang) search.set('lang', params.lang);
    const res = await fetch(`/api/admin/harness/detail?${search.toString()}`);
    const data = await res.json();
    if (!res.ok) throw new Error(data?.message || `HTTP ${res.status}`);
    return data;
  },

  /**
   * Install one artifact — one store entry, N copies (skills) or ONE runtime's package (plugins).
   * The request speaks a portable `key` (`<sourceId>:<ref>[#dir]`); `kind` picks the writer.
   */
  async harnessInstall(body: {
    key?: string;
    kind?: 'skill' | 'mcp' | 'plugin';
    repo?: string;
    sourceId?: string;
    skillDir?: string;
    manualSpec?: string;
    /** Manual MCP server (`kind` must be `mcp`): written into the host's own config, no source. */
    manualPayload?: { name: string; launch: HarnessMcpLaunch };
    /** Operator-edited MCP launch (install form): replaces the resolver's generated launch. */
    launch?: HarnessMcpLaunch;
    /** Gate 3 / gate 2 acknowledgement — without it an plugin/mcp install writes nothing. */
    confirm?: boolean;
    /** Surfaces the row was browsed on, besides the one that writes it (see `HarnessArtifactView`). */
    listedOn?: string[];
    /** GIT-BACKED plugin identity: the runtime's own marketplace chain installs `<plugin>@<name>`. */
    marketplace?: { repo: string; plugin: string; name: string };
    /** The market row's one-line description; the manifest keeps it when no resolver provides one. */
    description?: string;
    /** Per-profile plugin store (DSH): the profile this install lands in. */
    profile?: string;
    /** Console-generated id for the live install log (plugin subprocess output). */
    installLogId?: string;
    hosts: string[];
    scope?: 'global' | 'project';
    projectRoot?: string;
    projectId?: string;
  }): Promise<{
    status: string;
    artifactId: string;
    name: string;
    files?: number;
    bytes?: number;
    copies: { host: string; path?: string; external?: boolean }[];
    skipped: { host: string; code: string; message: string }[];
  }> {
    const res = await fetch('/api/admin/harness/install', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await res.json();
    if (!res.ok) {
      // `ambiguous` failures carry `candidates` (the skill directories found) — the install dialog
      // uses them to offer a picker; `confirm_required` carries `plan` (the exact commands/merges an
      // plugin or MCP install would perform) — the page shows it and retries with `confirm: true`.
      const err: Error & {
        code?: string;
        candidates?: string[];
        plan?: HarnessInstallTarget[];
        skipped?: { host: string; code: string; message: string }[];
      } = new Error(data?.message || `HTTP ${res.status}`);
      err.code = data?.code;
      err.candidates = data?.candidates;
      err.plan = data?.plan;
      err.skipped = data?.skipped;
      throw err;
    }
    return data;
  },

  /** Poll one live install's mirrored output (see POST /harness/install's `installLogId`). */
  async harnessInstallLog(id: string): Promise<{ status: string; lines: string[]; done: boolean; error?: string }> {
    const res = await fetch(`/api/admin/harness/install-log/${encodeURIComponent(id)}`);
    const data = await res.json();
    if (!res.ok) throw new Error(data?.message || `HTTP ${res.status}`);
    return data;
  },

  /** Read ONE existing MCP server back as a launch (env/header KEY NAMES only). */
  async harnessMcpEntry(params: {
    host: string;
    name: string;
    scope?: 'global' | 'project';
    projectId?: string;
    /** The workspace whose landing holds the entry (main space or a linked worktree). */
    projectRoot?: string;
  }): Promise<HarnessMcpEntry> {
    const search = new URLSearchParams({ host: params.host, name: params.name, scope: params.scope ?? 'global' });
    if (params.projectId) search.set('projectId', params.projectId);
    if (params.projectRoot) search.set('projectRoot', params.projectRoot);
    const res = await fetch(`/api/admin/harness/mcp/entry?${search.toString()}`);
    const data = await res.json();
    if (!res.ok) {
      const err = new Error(data?.message || `HTTP ${res.status}`) as Error & { code?: string };
      err.code = data?.code;
      throw err;
    }
    return data;
  },

  /**
   * Ask the MCP Registry for the latest `server.json` of every server matching `q` (a package name
   * or a registry name). Read-only; the answer drives the visual parameter form.
   */
  async harnessMcpRegistry(q: string): Promise<{ status: string; candidates: HarnessMcpRegistryCandidate[] }> {
    const res = await fetch(`/api/admin/harness/mcp/registry?q=${encodeURIComponent(q)}`);
    const data = await res.json();
    if (!res.ok) {
      const err = new Error(data?.message || `HTTP ${res.status}`) as Error & { code?: string };
      err.code = data?.code;
      throw err;
    }
    return data;
  },

  /**
   * Read one published npm package and list the CLI flags its own parser reads
   * (`--transport`, `--port`, `--dsn` …). The tarball is downloaded and scanned in memory;
   * the package is never executed.
   */
  async harnessMcpCli(pkg: string, registry: 'npm' | 'pypi' = 'npm'): Promise<HarnessMcpCliProbe> {
    const res = await fetch(
      `/api/admin/harness/mcp/cli?pkg=${encodeURIComponent(pkg)}&registry=${registry}`
    );
    const data = await res.json();
    if (!res.ok) {
      const err = new Error(data?.message || `HTTP ${res.status}`) as Error & { code?: string };
      err.code = data?.code;
      throw err;
    }
    return data;
  },

  /**
   * Change one existing MCP server's launch. Gate 2: without `confirm` the backend answers
   * `confirm_required` with the exact file/container plan and writes nothing.
   */
  async harnessMcpEdit(body: {
    host: string;
    name: string;
    launch: HarnessMcpLaunch;
    /** The manifest record to keep in sync; absent for a runtime-installed (discovered) entry. */
    artifactId?: string;
    scope?: 'global' | 'project';
    /** Project attribution for `project` scope. */
    projectId?: string;
    /** Landing resolution for `project` scope: the selected workspace (main space or worktree). */
    projectRoot?: string;
    confirm?: boolean;
  }): Promise<{
    status: string;
    changed: boolean;
    host: string;
    name: string;
    file: string;
    container: string;
    artifactId: string | null;
  }> {
    const res = await fetch('/api/admin/harness/mcp/edit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: 'global', ...body }),
    });
    const data = await res.json();
    if (!res.ok) {
      const err = new Error(data?.message || `HTTP ${res.status}`) as Error & {
        code?: string;
        plan?: HarnessInstallTarget[];
      };
      err.code = data?.code;
      err.plan = data?.plan;
      throw err;
    }
    return data;
  },

  async harnessMcpInspect(body: { target: McpInspectTarget; refresh?: boolean }): Promise<McpInspectSnapshot> {
    const res = await fetch('/api/admin/harness/mcp/inspect', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await res.json();
    if (!res.ok) {
      const err = new Error(data?.message || `HTTP ${res.status}`) as Error & { code?: string };
      err.code = data?.code;
      throw err;
    }
    return data;
  },

  async harnessMcpDisconnect(sessionId: string): Promise<{ status: string; closed: boolean }> {
    const res = await fetch('/api/admin/harness/mcp/disconnect', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId }),
    });
    return res.json();
  },

  async harnessMcpCallTool(body: {
    sessionId?: string;
    target?: McpInspectTarget;
    toolName: string;
    arguments?: Record<string, unknown>;
    timeoutMs?: number;
  }): Promise<McpCallToolResponse> {
    const res = await fetch('/api/admin/harness/mcp/call-tool', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await res.json();
    if (!res.ok) {
      const err = new Error(data?.message || `HTTP ${res.status}`) as Error & { code?: string };
      err.code = data?.code;
      throw err;
    }
    return data;
  },

  async harnessMcpReadResource(body: {
    sessionId?: string;
    target?: McpInspectTarget;
    uri: string;
    timeoutMs?: number;
  }): Promise<McpReadResourceResponse> {
    const res = await fetch('/api/admin/harness/mcp/read-resource', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await res.json();
    if (!res.ok) {
      const err = new Error(data?.message || `HTTP ${res.status}`) as Error & { code?: string };
      err.code = data?.code;
      throw err;
    }
    return data;
  },

  async harnessMcpGetPrompt(body: {
    sessionId?: string;
    target?: McpInspectTarget;
    promptName: string;
    arguments?: Record<string, string>;
    timeoutMs?: number;
  }): Promise<McpGetPromptResponse> {
    const res = await fetch('/api/admin/harness/mcp/get-prompt', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await res.json();
    if (!res.ok) {
      const err = new Error(data?.message || `HTTP ${res.status}`) as Error & { code?: string };
      err.code = data?.code;
      throw err;
    }
    return data;
  },

  /**
   * Translate one description into the console language (derived cache; may call the gateway).
   *
   * `format: 'markdown'` selects the long-form contract (a README): every prose segment is
   * translated in chunks (fenced code preserved verbatim) and rejoined in document order. `refresh`
   * (long-form only) re-translates a document that already has a cached rendering, replacing it on
   * success.
   */
  async translate(body: {
    text: string;
    lang: string;
    format?: 'markdown';
    refresh?: boolean;
  }): Promise<{
    status: string;
    text: string;
    cached: boolean;
    model: string;
  }> {
    const res = await fetch('/api/admin/translate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await res.json();
    if (!res.ok) {
      const error = new Error(data?.message || `HTTP ${res.status}`) as Error & { code?: string };
      error.code = data?.code;
      throw error;
    }
    return data;
  },

  /**
   * Long-form translation with live progress. The server answers NDJSON: `progress` events carry
   * (completed chunks, total) while the README is translated, then exactly one `result` or `error`.
   * Resolves with the final rendering; a streamed error rejects like the plain route does.
   */
  async translateStream(
    body: { text: string; lang: string; refresh?: boolean },
    onProgress: (done: number, total: number) => void
  ): Promise<{ text: string; cached: boolean; model: string }> {
    const res = await fetch('/api/admin/translate-stream', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...body, format: 'markdown' }),
    });
    if (!res.ok || !res.body) {
      const data = await res.json().catch(() => undefined);
      const error = new Error(data?.message || `HTTP ${res.status}`) as Error & { code?: string };
      error.code = data?.code;
      throw error;
    }
    const out: { value?: { text: string; cached: boolean; model: string } } = {};
    let failure: string | null = null;
    await readNdjsonLines(res, (line) => {
      let evt: Record<string, unknown>;
      try {
        evt = JSON.parse(line) as Record<string, unknown>;
      } catch {
        return; // A malformed line must not kill the stream — skip it.
      }
      if (evt.type === 'progress' && typeof evt.done === 'number' && typeof evt.total === 'number') {
        onProgress(evt.done, evt.total);
      } else if (evt.type === 'result' && typeof evt.text === 'string') {
        out.value = { text: evt.text, cached: evt.cached === true, model: typeof evt.model === 'string' ? evt.model : '' };
      } else if (evt.type === 'error') {
        failure = typeof evt.message === 'string' && evt.message ? evt.message : 'translation failed';
      }
    });
    if (failure) throw new Error(failure);
    if (!out.value) throw new Error('translation stream ended without a result');
    return out.value;
  },

  /** Batch translation, one chunk per call (the page walks the list in chunks). */
  async translateBatch(body: { lang: string; texts: string[] }): Promise<{
    status: string;
    results: Record<string, { text: string; model: string; cached: boolean }>;
    errors: { text: string; code: string; message: string }[];
  }> {
    const res = await fetch('/api/admin/translate-batch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await res.json();
    if (!res.ok) {
      const error = new Error(data?.message || `HTTP ${res.status}`) as Error & { code?: string };
      error.code = data?.code;
      throw error;
    }
    return data;
  },

  /** Cache-only translation lookup (never calls a model). `format: 'markdown'` reads the README
   *  store instead of the description one, so a page translated yesterday opens translated. */
  async translationsLookup(body: { lang: string; texts: string[]; format?: 'markdown' }): Promise<{
    status: string;
    translations: Record<string, { text: string; model: string }>;
  }> {
    const res = await fetch('/api/admin/translations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  },

  /** Fire the real translation chain over a one-line payload — the default-model picker's
   *  "test" button, testing the PICKER'S PENDING value (test before save; empty = unset).
   *  Never writes the cache; an explicit click is the explicit one-call spend. */
  async translationProbe(lang = 'en', model?: string): Promise<{
    ok: boolean;
    model?: string;
    chain: string[];
    latencyMs: number;
    attempts: { model: string; ok: boolean; error?: string }[];
    code?: 'no_api_key' | 'unsupported_lang' | 'upstream';
  }> {
    const res = await fetch('/api/admin/translations/probe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ lang, ...(model !== undefined ? { model } : {}) }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  },

  /** Fire the real /v1/systemone fallback path — the System One picker's "test" button, testing
   *  the PICKER'S PENDING value (test before save; empty = unset). A real surface request:
   *  captured like one, and a pick naming a combo or a tier walks the same candidate chain a
   *  client request would, so one click can cost several upstream calls (the returned `model`
   *  names whoever ANSWERED, not necessarily the first candidate). */
  async systemoneProbe(model?: string): Promise<{
    ok: boolean;
    configured: string;
    model?: string;
    latencyMs: number;
    code?: 'not_configured' | 'no_api_key' | 'upstream';
    error?: string;
  }> {
    const res = await fetch('/api/admin/systemone/probe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(model !== undefined ? { model } : {}),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  },

  /** Execute a plan. A 409 means the plan is stale / unknown / needs `discardLocalEdits`. */
  async harnessApply(body: { planId: string; discardLocalEdits?: boolean }): Promise<{
    status: string;
    removed: string[];
    trashDir: string | null;
    prunedArtifacts?: string[];
    /** Operator-facing explanation, present when the apply did something a generic "removed N"
     *  line would misstate (e.g. a package-manager record pruned while the package stays). */
    message?: string;
  }> {
    const res = await fetch('/api/admin/harness/apply', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await res.json();
    if (!res.ok) {
      const error = new Error(data?.message || `HTTP ${res.status}`) as Error & { code?: string };
      error.code = data?.code;
      throw error;
    }
    return data;
  },

  // ---------------------------------------------------------------------------
  // Plugin catalog (ADR-0015 §D10): one merged directory per harness.
  // ---------------------------------------------------------------------------

  async harnessPluginCatalog(
    harness: string,
    opts: { q?: string; page?: number; pageSize?: number; sort?: string } = {},
  ): Promise<{
    status: string;
    sort: string;
    rows: HarnessCatalogRow[];
    page: number;
    pageSize: number;
    hasMore: boolean;
    total: number | null;
    notes: string[];
    sections?: HarnessCatalogSection[];
  }> {
    const search = new URLSearchParams();
    if (opts.q) search.set('q', opts.q);
    if (opts.page) search.set('page', String(opts.page));
    if (opts.pageSize) search.set('pageSize', String(opts.pageSize));
    if (opts.sort) search.set('sort', opts.sort);
    const res = await fetch(`/api/admin/harness/plugins/${encodeURIComponent(harness)}/catalog?${search.toString()}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  },

  async harnessPluginSources(harness: string, kind?: 'skill' | 'plugin' | 'mcp'): Promise<{
    status: string;
    extensionDir: string | null;
    sources: HarnessCatalogSource[];
    operator: HarnessMarketplaceEntry[];
  }> {
    const res = await fetch(`/api/admin/harness/plugins/${encodeURIComponent(harness)}/sources${kind ? `?kind=${kind}` : ''}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  },

  async harnessSyncHarnessMarketplaces(harness: string): Promise<{
    status: string;
    timestamp: number;
    discovered: { name: string; repo: string; type?: string; origin?: string }[];
    imported: { slug: string; repo: string }[];
    synced: { host: string; action: string; repo: string; ok: boolean; command?: string[]; error?: string }[];
    summary: { discoveredCount: number; importedCount: number; syncedCount: number; failedCount: number };
  }> {
    const res = await fetch(`/api/admin/harness/plugins/${encodeURIComponent(harness)}/sources/sync`, { method: 'POST' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  },

  async harnessPluginCheckSource(harness: string, url: string, opts: { type?: 'github' | 'npm' | 'pypi'; kind?: 'plugin' | 'mcp'; extensionDir?: string } = {}): Promise<{
    status: string;
    ok: boolean;
    skills: number;
    mcps: number;
    plugins: number;
    hosts: string[];
    marketplace: string | null;
    /** Duplicate of the backend contract's `SourceOutcome` (ADR-0015 §D11). */
    reason?: SourceReason;
    params?: Record<string, string>;
    message?: string;
  }> {
    const res = await fetch(`/api/admin/harness/plugins/${encodeURIComponent(harness)}/sources/check`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url, type: opts.type, kind: opts.kind, extensionDir: opts.extensionDir }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  },

  async harnessPluginRegisterSource(
    harness: string,
    url: string,
    opts: { type?: 'github' | 'npm' | 'pypi'; kind?: 'plugin' | 'mcp'; extensionDir?: string; rescan?: { enabled?: boolean; intervalMs?: number }; catalog?: string; shared?: boolean } = {},
  ): Promise<{ status: string; reason?: SourceReason; params?: Record<string, string>; message?: string }> {
    const res = await fetch(`/api/admin/harness/plugins/${encodeURIComponent(harness)}/sources`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url, type: opts.type, kind: opts.kind, extensionDir: opts.extensionDir, rescan: opts.rescan, catalog: opts.catalog, shared: opts.shared }),
    });
    const data = await res.json();
    if (!res.ok) throw new SourceOutcomeError(data?.message || `HTTP ${res.status}`, data?.reason, data?.params);
    return data;
  },

  async harnessPluginRemoveSource(harness: string, slug: string): Promise<{ status: string }> {
    const res = await fetch(`/api/admin/harness/plugins/${encodeURIComponent(harness)}/sources/${encodeURIComponent(slug)}`, { method: 'DELETE' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  },

  async harnessPluginUpdateSource(harness: string, slug: string, patch: { enabled?: boolean; catalog?: string; rescan?: { enabled?: boolean; intervalMs?: number } }): Promise<{ status: string }> {
    const res = await fetch(`/api/admin/harness/plugins/${encodeURIComponent(harness)}/sources/${encodeURIComponent(slug)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  },

  async harnessPluginRescanSource(harness: string, slug: string): Promise<{ status: string; diff: { added: string[]; removed: string[] } | null; rows: number }> {
    const res = await fetch(`/api/admin/harness/plugins/${encodeURIComponent(harness)}/sources/${encodeURIComponent(slug)}/rescan`, { method: 'POST' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  },

  async harnessPluginSourceSnapshots(harness: string, slug: string): Promise<{ status: string; snapshots: HarnessSourceSnapshot[] }> {
    const res = await fetch(`/api/admin/harness/plugins/${encodeURIComponent(harness)}/sources/${encodeURIComponent(slug)}/snapshots`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  },

  /**
   * Skill sources are GLOBAL (ADR-0015 §D11): the route carries no harness, because a skill
   * registry serves every harness alike. Plugin sources keep their per-harness `/plugins/` verbs.
   */
  async harnessSkillSources(): Promise<{
    status: string;
    sources: HarnessCatalogSource[];
    operator: HarnessMarketplaceEntry[];
  }> {
    const res = await fetch('/api/admin/harness/skills/sources');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  },

  async harnessSkillCheckSource(url: string): Promise<{
    status: string;
    ok: boolean;
    skills: number;
    plugins: number;
    reason?: SourceReason;
    params?: Record<string, string>;
    message?: string;
  }> {
    const res = await fetch('/api/admin/harness/skills/sources/check', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  },

  async harnessSkillRegisterSource(
    url: string,
    opts: { catalog?: string; rescan?: { enabled?: boolean; intervalMs?: number } } = {},
  ): Promise<{ status: string; reason?: SourceReason; params?: Record<string, string>; message?: string }> {
    const res = await fetch('/api/admin/harness/skills/sources', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url, catalog: opts.catalog, rescan: opts.rescan }),
    });
    const data = await res.json();
    if (!res.ok) throw new SourceOutcomeError(data?.message || `HTTP ${res.status}`, data?.reason, data?.params);
    return data;
  },

  async harnessSkillUpdateSource(
    slug: string,
    patch: { enabled?: boolean; catalog?: string; rescan?: { enabled?: boolean; intervalMs?: number } },
  ): Promise<{ status: string }> {
    const res = await fetch(`/api/admin/harness/skills/sources/${encodeURIComponent(slug)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  },

  async harnessSkillRemoveSource(slug: string): Promise<{ status: string }> {
    const res = await fetch(`/api/admin/harness/skills/sources/${encodeURIComponent(slug)}`, { method: 'DELETE' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  },

  async harnessSkillRescanSource(slug: string): Promise<{ status: string; diff: { added: string[]; removed: string[] } | null; rows: number }> {
    const res = await fetch(`/api/admin/harness/skills/sources/${encodeURIComponent(slug)}/rescan`, { method: 'POST' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  },

  async harnessPluginInstall(
    harness: string,
    row: HarnessCatalogRow,
    opts: { scope?: string; confirm?: boolean } = {},
  ): Promise<{ status: string; ok?: boolean; artifactId?: string; name?: string; message?: string }> {
    const res = await fetch(`/api/admin/harness/plugins/${encodeURIComponent(harness)}/install`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ row, ...opts }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data?.message || `HTTP ${res.status}`);
    return data;
  },

  /**
   * Quota tracking overview (GET /api/admin/quota): the connected
   * credential directory with per-credential quota views + served usage, the
   * release coverage plan, rejected quotaProbes entries, and the burn-event ledger.
   */
  async getQuotaOverview(signal?: AbortSignal): Promise<QuotaOverview> {
    const res = await fetch('/api/admin/quota', { signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  },

  /** Last raw HTTP exchange for one credential (GET /api/admin/quota/last-probe):
   *  the quota endpoint's own response, memory-only on the backend. */
  async getLastProbe(providerId: string, keyHashPrefix: string): Promise<{ status: string; http: LastProbeCapture | null }> {
    const qs = `providerId=${encodeURIComponent(providerId)}&keyHashPrefix=${encodeURIComponent(keyHashPrefix)}`;
    const res = await fetch(`/api/admin/quota/last-probe?${qs}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  },

  /** Manual refresh (POST /api/admin/quota/refresh): one credential, or the whole
   *  schedule when no identity given. The backend invalidates and then runs
   *  ONE bounded probe cycle inside the request — resolving means the next
   *  GET already carries fresh numbers, unless an active 429 gate stopped it
   *  (`rateLimited`) or the budget ran out (`pending` left for the next tick). */
  async refreshQuota(target?: { providerId: string; keyHashPrefix: string }): Promise<{
    status: string;
    success: boolean;
    reasonCode?: string;
    probed?: number;
    pending?: number;
    rateLimited?: boolean;
    /** Epoch ms the scope may be refreshed again (rides `reasonCode: 'cooldown'`). */
    nextAllowedAt?: number;
  }> {
    const res = await fetch('/api/admin/quota/refresh', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(target ?? {}),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  },

  /**
   * Set / clear ONE credential's outbound caps (config `credentials:` overlay
   * write — the credential itself is not touched). `limits: []` or `null`
   * clears the entry. Hot: the gateway reloads the rule table on save.
   */
  async setCredentialLimits(payload: {
    provider: string;
    keyHashPrefix: string;
    limits: RateLimitRule[] | null;
  }): Promise<{
    status: string;
    success: boolean;
    limits?: RateLimitRule[];
    windows?: RateLimitSnapshotEntry[];
    error?: string;
  }> {
    const res = await fetch('/api/admin/credentials/limits', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    return res.json();
  },

  // ── Console webAuth ────────────────────────────────────────────────────────

  /** Session probe — App boot gate: does the console need a login? */
  async getAuthSession(): Promise<AuthSessionResponse> {
    const res = await fetch('/api/admin/auth/session');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  },

  async login(username: string, password: string): Promise<{ status?: string; success?: boolean; message?: string }> {
    const res = await fetch('/api/admin/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(body?.message || `HTTP ${res.status}`) as Error & { status?: number };
      err.status = res.status;
      throw err;
    }
    return body;
  },

  async logout(): Promise<{ status: string }> {
    const res = await fetch('/api/admin/auth/logout', { method: 'POST' });
    return res.json();
  },

  async getWebAuthConfig(): Promise<{ status: string; webAuth: WebAuthConfigView }> {
    const res = await fetch('/api/admin/auth/config');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  },

  async updateWebAuthConfig(
    payload: { enabled?: boolean; username?: string; password?: string }
  ): Promise<{ status: string; webAuth: WebAuthStatus; message?: string }> {
    const res = await fetch('/api/admin/auth/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(body?.message || `HTTP ${res.status}`) as Error & { status?: number };
      err.status = res.status;
      throw err;
    }
    return body;
  },

  /** Effective model view for one key — what it can see & use right now. */
  async getKeyModels(
    id: string
  ): Promise<{
    status: string;
    mode: 'none' | 'allow' | 'deny';
    policyModels: string[];
    models: {
      id: string;
      kind: 'auto' | 'tier' | 'combo' | 'model' | 'variant';
      provider: string;
      tiers?: string[];
      tier?: string;
      virtual: boolean;
      allowed: boolean;
    }[];
  }> {
    const res = await fetch(`/api/admin/api-keys/${encodeURIComponent(id)}/models`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  },

  /* ------------------------------------------------------------------ *
   * Request-capture archive (full bodies, opt-in; /api/admin/capture/*)
   * ------------------------------------------------------------------ */

  async getCaptureStatus(): Promise<CaptureStatus> {
    const res = await fetch('/api/admin/capture/status');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  },

  async getCaptureDates(): Promise<CaptureDateRow[]> {
    const res = await fetch('/api/admin/capture/dates');
    if (!res.ok) return [];
    const json = await res.json();
    return json.dates || [];
  },

  async getCaptureSessions(date: string, apiKey?: string): Promise<CaptureSessionRow[]> {
    const qs = apiKey ? `?apiKey=${encodeURIComponent(apiKey)}` : '';
    const res = await fetch(`/api/admin/capture/${encodeURIComponent(date)}/sessions${qs}`);
    if (!res.ok) return [];
    const json = await res.json();
    return json.sessions || [];
  },

  /** Locate a session's archive(s) across all dates by raw session id. */
  async findCaptureSessions(sessionId: string): Promise<CaptureSessionMatch[]> {
    const qs = new URLSearchParams({ id: sessionId });
    const res = await fetch(`/api/admin/capture/find-session?${qs.toString()}`);
    if (!res.ok) return [];
    const json = await res.json();
    return json.matches || [];
  },

  /** THE ONE capture read. Paging is in REQUESTS; each request carries its
   *  complete `exchanges[]`, projected into a view for the console chips. */
  async getCaptureEvents(
    date: string,
    file: string,
    limit = 50,
    bodies: 'full' | 'none' | 'chat' = 'full',
    stitched = true,
    /** 1-based page counted from the NEWEST end. */
    page = 1
  ): Promise<{
    events: CaptureEvent[];
    requests: CaptureRequestView[];
    totalLines: number;
    /** Requests in the read window (the pager's exact denominator). */
    totalRequests: number;
    /** Distinct write-time turn ordinals in the read window. */
    totalTurns: number;
    windowComplete: boolean;
    fileTruncated: boolean;
    fragments?: CaptureFragmentRow[];
    page: number;
    totalPages: number;
    hasOlder: boolean;
    hasNewer: boolean;
  }> {
    const params = new URLSearchParams({
      limit: String(limit),
      bodies,
      page: String(page),
      ...(stitched ? { stitched: '1' } : {}),
    });
    const res = await fetch(
      `/api/admin/capture/${encodeURIComponent(date)}/${encodeURIComponent(file)}/events?${params.toString()}`
    );
    if (!res.ok) {
      return {
        events: [],
        requests: [],
        totalLines: 0,
        totalRequests: 0,
        totalTurns: 0,
        windowComplete: true,
        fileTruncated: false,
        page: 1,
        totalPages: 1,
        hasOlder: false,
        hasNewer: false,
      };
    }
    const json = await res.json();
    return {
      ...json,
      events: Array.isArray(json.events) ? json.events : [],
      requests: Array.isArray(json.requests) ? json.requests.map(toCaptureRequestView) : [],
      totalRequests: Number(json.totalRequests) || 0,
      totalTurns: Number(json.totalTurns) || 0,
      fragments: Array.isArray(json.fragments) ? json.fragments : undefined,
    };
  },

  /** EXACT whole-archive summary: the request count and the WRITE-TIME turn
   *  index (one entry per `turnIndex`). Display-only — pagination stays
   *  window-bounded. Resolves `null` when the scan is unavailable so callers
   *  keep their previous/unknown state instead of rendering a bogus zero. */
  async getCaptureSummary(
    date: string,
    file: string,
    stitched = true
  ): Promise<CaptureArchiveSummary | null> {
    const res = await fetch(
      `/api/admin/capture/${encodeURIComponent(date)}/${encodeURIComponent(file)}/summary${stitched ? '?stitched=1' : ''
      }`
    );
    if (!res.ok) return null;
    const json = await res.json();
    return {
      requests: Number(json.requests) || 0,
      fragments: Number(json.fragments) || 0,
      turns: Array.isArray(json.turns) ? json.turns : [],
    };
  },

  /** Full wire bodies for ONE request, fetched on demand (metadata-first
   *  list reads). The key is its `requestId` or any of its event ids. */
  async getCaptureRequest(
    date: string,
    file: string,
    requestId: string,
    stitched = true
  ): Promise<CaptureRequestView | null> {
    const res = await fetch(
      `/api/admin/capture/${encodeURIComponent(date)}/${encodeURIComponent(
        file
      )}/request?id=${encodeURIComponent(requestId)}${stitched ? '&stitched=1' : ''}`
    );
    if (!res.ok) return null;
    const json = await res.json();
    return json.request ? toCaptureRequestView(json.request) : null;
  },

  async getCaptureRecords(
    date: string,
    file: string,
    limit = 200
  ): Promise<{ records: Record<string, unknown>[]; totalLines: number; fileTruncated: boolean }> {
    const res = await fetch(
      `/api/admin/capture/${encodeURIComponent(date)}/${encodeURIComponent(file)}?limit=${limit}`
    );
    if (!res.ok) return { records: [], totalLines: 0, fileTruncated: false };
    return res.json();
  },

  /** URL of one session archive as JSONL; `exclude` strips body fields, metadata always kept. */
  captureArchiveUrl(date: string, file: string, exclude?: string[]): string {
    const params = new URLSearchParams({ format: 'raw' });
    if (exclude && exclude.length > 0) params.set('exclude', exclude.join(','));
    return `/api/admin/capture/${encodeURIComponent(date)}/${encodeURIComponent(file)}?${params.toString()}`;
  },

  async deleteCaptureDate(date: string): Promise<{ status: string; message?: string }> {
    const res = await fetch(`/api/admin/capture/${encodeURIComponent(date)}`, { method: 'DELETE' });
    return res.json();
  },

  async deleteCaptureSession(date: string, file: string): Promise<{ status: string; message?: string }> {
    const res = await fetch(
      `/api/admin/capture/${encodeURIComponent(date)}/${encodeURIComponent(file)}`,
      { method: 'DELETE' }
    );
    return res.json();
  },

  /** Streamed replay of POST /api/admin/capture/replay (one-shot, never
   *  recorded): the endpoint answers NDJSON; each parsed event goes to
   *  `onEvent` so the dialog renders the body incrementally. */
  async replayCaptureRequest(spec: ReplaySpec, onEvent: (evt: CaptureReplayStreamEvent) => void): Promise<void> {
    const res = await fetch('/api/admin/capture/replay', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(spec),
    });
    if (!res.ok || !res.body) {
      const json = await res.json().catch(() => undefined);
      onEvent({ type: 'error', message: json?.message || `HTTP ${res.status}` });
      return;
    }
    await readNdjsonLines(res, (line) => {
      try {
        const raw = JSON.parse(line) as Record<string, unknown>;
        if (typeof raw.type === 'string') {
          onEvent(raw as unknown as CaptureReplayStreamEvent);
        } else if (raw.status === 'ok' && typeof raw.body === 'string') {
          // Legacy (pre-NDJSON) gateway: one whole-payload JSON answer.
          // Convert so the dialog still renders instead of erroring.
          onEvent({ type: 'chunk', text: raw.body });
          onEvent({ type: 'end', truncated: Boolean(raw.truncated) });
        } else if (raw.status === 'error') {
          onEvent({ type: 'error', message: String(raw.message || 'replay failed') });
        }
      } catch {
        // A malformed line must not kill the stream — skip it.
      }
    });
  },
  /** ---- Local inference engines (Local Models console) ----------------- */

  async getLocalEngines(opts: { signal?: AbortSignal } = {}): Promise<LocalEnginesResponse> {
    const res = await fetch('/api/admin/local-models/engines', { signal: opts.signal });
    const body = await res.json().catch(() => null);
    if (!res.ok) throw new Error((body as { message?: string } | null)?.message || `HTTP ${res.status}`);
    return body as LocalEnginesResponse;
  },

  async detectLocalDependencies(opts: { refresh?: boolean; signal?: AbortSignal } = {}): Promise<LocalDetectResponse> {
    const suffix = opts.refresh ? '?refresh=1' : '';
    const res = await fetch(`/api/admin/local-models/detect${suffix}`, { method: 'POST', signal: opts.signal });
    const body = await res.json().catch(() => null);
    if (!res.ok) throw new Error((body as { message?: string } | null)?.message || `HTTP ${res.status}`);
    return body as LocalDetectResponse;
  },

  async getLocalEngineReleases(id: LocalEngineId): Promise<{ status: string; tags: string[]; message?: string }> {
    const res = await fetch(`/api/admin/local-models/engines/${encodeURIComponent(id)}/releases`);
    return res.json();
  },

  /** Which targets the current release actually ships (drives chip state). */
  async getLocalEngineAvailability(): Promise<LocalEngineAvailabilityResponse> {
    const res = await fetch('/api/admin/local-models/engines/availability');
    const body = await res.json().catch(() => null);
    if (!res.ok) throw new Error((body as { message?: string } | null)?.message || `HTTP ${res.status}`);
    return body as LocalEngineAvailabilityResponse;
  },

  /**
   * Install/update a local engine. NDJSON: `stage` events carry the install
   * phase (resolve/download/extract/finalize), `progress` carries per-asset
   * byte counts (total 0 = unknown size), exactly one `result` ends the
   * stream. A cancelled transfer keeps its staged bytes — the next call
   * resumes (same contract as the mihomo core install).
   */
  async installLocalEngine(
    id: LocalEngineId,
    opts: { target?: string; version?: string; restart?: boolean; onEvent?: (event: LocalInstallProgress) => void; signal?: AbortSignal } = {},
  ): Promise<LocalInstallResult> {
    const res = await fetch(`/api/admin/local-models/engines/${encodeURIComponent(id)}/install`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...(opts.target ? { target: opts.target } : {}),
        ...(opts.version ? { version: opts.version } : {}),
        ...(opts.restart ? { restart: true } : {}),
      }),
      signal: opts.signal,
    });
    return readInstallStream(res, opts.onEvent);
  },

  /** Install (or repair) ONE installation asset — the engine's front-end
   *  runtime or a shape engine. Same NDJSON protocol as the engine install, on
   *  its own transfer, so its bytes never mix with engine/model progress. */
  async installLocalEngineAsset(
    id: LocalEngineId,
    asset: string,
    opts: { restart?: boolean; onEvent?: (event: LocalInstallProgress) => void; signal?: AbortSignal } = {},
  ): Promise<LocalInstallResult> {
    const res = await fetch(`/api/admin/local-models/engines/${encodeURIComponent(id)}/assets/install`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ asset, ...(opts.restart ? { restart: true } : {}) }),
      signal: opts.signal,
    });
    return readInstallStream(res, opts.onEvent);
  },

  /** Delete one installation asset from disk. Refused (409/400) while a run of
   *  the engine is live, or when the path is an operator-pinned workspace. */
  async removeLocalEngineAsset(id: LocalEngineId, asset: string): Promise<LocalUninstallResponse> {
    const res = await fetch(
      `/api/admin/local-models/engines/${encodeURIComponent(id)}/assets/${encodeURIComponent(asset)}`,
      { method: 'DELETE' },
    );
    const body = await res.json().catch(() => null);
    if (!res.ok) return { status: 'error', message: (body as { message?: string } | null)?.message || `HTTP ${res.status}` };
    return body as LocalUninstallResponse;
  },

  async uninstallLocalEngine(id: LocalEngineId, target: string): Promise<LocalUninstallResponse> {
    const res = await fetch(`/api/admin/local-models/engines/${encodeURIComponent(id)}?target=${encodeURIComponent(target)}`, { method: 'DELETE' });
    const body = await res.json().catch(() => null);
    if (!res.ok) return { status: 'error', message: (body as { message?: string } | null)?.message || `HTTP ${res.status}` };
    return body as LocalUninstallResponse;
  },

  /** ---- HuggingFace marketplace (Local Models console) ---------------- */

  /**
   * The market page fires a dozen metadata reads on mount, so a hung gateway
   * (or a proxy a hub read is stuck behind) must surface as an error row
   * instead of leaving the page's spinner up forever. The backend applies its
   * own Hub deadline (`local/hf.ts` `HF_READ_TIMEOUT_MS`); this is the
   * console-side backstop, one round-trip looser.
   */
  async searchHfModels(query: string, limit = 24, opts: { signal?: AbortSignal; refresh?: boolean } = {}): Promise<LocalHfSearchResponse> {
    const q = new URLSearchParams({ limit: String(limit) });
    if (query.trim()) q.set('q', query.trim());
    if (opts.refresh) q.set('refresh', '1');
    const res = await fetchWithDeadline(`/api/admin/local-models/hf/search?${q}`, 'HuggingFace search', MARKET_READ_TIMEOUT_MS, opts.signal);
    const body = await res.json().catch(() => null);
    if (!res.ok) throw hfReadError(body, res.status);
    const payload = body as LocalHfSearchResponse | null;
    if (payload?.code === 'rate_limited') {
      throw new MarketRateLimitError(payload.message || 'HuggingFace rate limited the search', payload.retryAfterMs ?? 0);
    }
    if (opts.refresh && payload?.message) throw new Error(payload.message);
    return payload as LocalHfSearchResponse;
  },

  /** Exact metadata for a few repos, in one round trip. The pinned picks are
   *  editorial and need not be trending, so the snapshot alone cannot give
   *  them downloads/likes; this is that read. */
  async getHfModelSummaries(repos: string[], opts: { signal?: AbortSignal; refresh?: boolean } = {}): Promise<LocalHfModelSummariesResponse> {
    const q = new URLSearchParams({ repos: repos.join(',') });
    if (opts.refresh) q.set('refresh', '1');
    const res = await fetchWithDeadline(`/api/admin/local-models/hf/summaries?${q}`, 'HuggingFace model summaries', MARKET_READ_TIMEOUT_MS, opts.signal);
    const body: unknown = await res.json().catch(() => null);
    if (!res.ok) throw hfReadError(body, res.status);
    return body as LocalHfModelSummariesResponse;
  },

  /** The Recommended tab's list: the gateway's persisted Hub-trending snapshot.
   *  `refresh` re-reads upstream now; `wait` joins that read instead of taking
   *  the current snapshot. The SWR key around this call supplies caching. */
  async getHfRecommended(opts: { signal?: AbortSignal; refresh?: boolean; wait?: boolean; force?: boolean } = {}): Promise<LocalHfRecommendedResponse> {
    const q = new URLSearchParams();
    if (opts.refresh) q.set('refresh', '1');
    if (opts.wait) q.set('wait', '1');
    if (opts.force) q.set('force', '1');
    const suffix = q.toString() ? `?${q.toString()}` : '';
    const res = await fetchWithDeadline(`/api/admin/local-models/hf/recommended${suffix}`, 'HuggingFace recommendations', MARKET_READ_TIMEOUT_MS, opts.signal);
    const body = await res.json().catch(() => null);
    if (!res.ok) throw hfReadError(body, res.status);
    return body as LocalHfRecommendedResponse;
  },

  async getHfModelFiles(repo: string, opts: { signal?: AbortSignal; refresh?: boolean } = {}): Promise<LocalHfModelFilesResponse> {
    const q = new URLSearchParams({ id: repo });
    if (opts.refresh) q.set('refresh', '1');
    const res = await fetchWithDeadline(`/api/admin/local-models/hf/model?${q}`, 'HuggingFace model tree', MARKET_READ_TIMEOUT_MS, opts.signal);
    const body = await res.json().catch(() => null);
    if (!res.ok) throw hfReadError(body, res.status);
    return body as LocalHfModelFilesResponse;
  },

  async getLocalModels(opts: { signal?: AbortSignal } = {}): Promise<LocalModelsListResponse> {
    const res = await fetch('/api/admin/local-models/models', { signal: opts.signal });
    const body = await res.json().catch(() => null);
    if (!res.ok) throw new Error((body as { message?: string } | null)?.message || `HTTP ${res.status}`);
    return body as LocalModelsListResponse;
  },

  /** Local-models settings: effective values + where each came from. */
  async getLocalModelSettings(opts: { signal?: AbortSignal } = {}): Promise<LocalModelSettingsResponse> {
    const res = await fetch('/api/admin/local-models/settings', { signal: opts.signal });
    const body = await res.json().catch(() => null);
    if (!res.ok) throw new Error((body as { message?: string } | null)?.message || `HTTP ${res.status}`);
    return body as LocalModelSettingsResponse;
  },

  /** Partial settings update: omitted keys unchanged, '' clears a field. An
   *  engineSetup entry replaces that engine's setup ({} clears it),
   *  hfEndpointPresets replaces the WHOLE operator preset list (add and
   *  remove are both a list write), and engineOrder replaces the WHOLE engine
   *  preference list. */
  async updateLocalModelSettings(patch: { hfEndpoint?: string; hfEndpointPresets?: HfMirrorPreset[]; hfToken?: string; modelsDir?: string; pipIndex?: string; egress?: LocalEgress; engineSetup?: Record<string, Record<string, string>>; engines?: Record<string, { enabled?: boolean }>; engineOrder?: string[]; librarySync?: Partial<Record<LocalLibraryId, boolean>>; downloadConnections?: number }): Promise<{ status: string; message?: string }> {
    const res = await fetch('/api/admin/local-models/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    });
    const body = await res.json().catch(() => null);
    if (!res.ok) throw new Error((body as { message?: string } | null)?.message || `HTTP ${res.status}`);
    return body as { status: string };
  },

  /** GitHub integration token — a NEUTRAL credential shared by the harness,
   *  plugin market, engine releases and proxy core probe (not a local-model field).
   *  GET/PUT are display-safe: presence + source + masked hint only. */
  async getGithubToken(): Promise<GithubTokenView> {
    const res = await fetch('/api/admin/integrations/github-token');
    const body = await res.json().catch(() => null);
    if (!res.ok) throw new Error((body as { message?: string } | null)?.message || `HTTP ${res.status}`);
    return body as GithubTokenView;
  },

  /** Set (non-empty) or clear (empty string) the GitHub integration token. */
  async updateGithubToken(token: string): Promise<GithubTokenView> {
    const res = await fetch('/api/admin/integrations/github-token', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token }),
    });
    const body = await res.json().catch(() => null);
    if (!res.ok) throw new Error((body as { message?: string } | null)?.message || `HTTP ${res.status}`);
    return body as GithubTokenView;
  },

  /** Server-side probe of one GitHub mirror prefix/template (ADR-0048): goes
   *  out over the model-market egress and verifies raw, api, archive and git. */
  async probeGithubMirror(url: string): Promise<{
    status: string;
    ok?: boolean;
    ms?: number;
    code?: number;
    error?: string;
    checks?: Array<{ kind: string; ok: boolean; ms: number; code?: number; error?: string }>;
  }> {
    const res = await fetch('/api/admin/integrations/github-mirror-probe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url }),
    });
    const body = await res.json().catch(() => null);
    if (!res.ok) throw new Error((body as { message?: string } | null)?.message || `HTTP ${res.status}`);
    return body as {
      status: string;
      ok?: boolean;
      ms?: number;
      code?: number;
      error?: string;
      checks?: Array<{ kind: string; ok: boolean; ms: number; code?: number; error?: string }>;
    };
  },

  /** Whether the DFlash2 drafter is on disk, and the fetch in progress if any. */
  async getDrafter(): Promise<DrafterStatus> {
    const res = await fetch('/api/admin/local-models/settings/drafter');
    const body = await res.json().catch(() => null);
    if (!res.ok) throw new Error((body as { message?: string } | null)?.message || `HTTP ${res.status}`);
    return body as DrafterStatus;
  },

  /** Run the control bundle's drafter fetch. A fetch already running returns that job. */
  async startDrafterFetch(): Promise<{ status: string; code?: string; message?: string; job?: DrafterJob }> {
    const res = await fetch('/api/admin/local-models/settings/drafter', { method: 'POST' });
    const body = await res.json().catch(() => null);
    if (!res.ok) {
      const err = body as { message?: string; code?: string } | null;
      const error = new Error(err?.message || `HTTP ${res.status}`) as Error & { code?: string };
      error.code = err?.code;
      throw error;
    }
    return body as { status: string; job?: DrafterJob };
  },

  /** Stop the drafter fetch. The partial file stays and the next download resumes. */
  async cancelDrafterFetch(): Promise<{ status: string; job?: DrafterJob | null }> {
    const res = await fetch('/api/admin/local-models/settings/drafter', { method: 'DELETE' });
    const body = await res.json().catch(() => null);
    if (!res.ok) throw new Error((body as { message?: string } | null)?.message || `HTTP ${res.status}`);
    return body as { status: string; job?: DrafterJob | null };
  },

  /** Server-side HEAD latency probe for a mirror base URL. */
  async pingHfMirror(url: string): Promise<{ status: string; ok?: boolean; ms?: number; error?: string }> {
    const res = await fetch('/api/admin/local-models/settings/mirrors/ping', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url }),
    });
    const body = await res.json().catch(() => null);
    if (!res.ok) throw new Error((body as { message?: string } | null)?.message || `HTTP ${res.status}`);
    return body as { status: string; ok?: boolean; ms?: number; error?: string };
  },

  /** Server-side directory listing for the folder picker (empty path = drives/home).
   *  `ext` filters files (no dots); omit it with `files: true` to list every file.
   *  `models` asks for model-file roles and hides internal `.sha256`/`.part` sidecars. */
  async listFsDirectory(
    path = '',
    opts: { files?: boolean; ext?: string[]; models?: boolean } | boolean = false,
  ): Promise<FsListingResponse> {
    const normalized = typeof opts === 'boolean' ? { files: opts } : opts;
    const qs = new URLSearchParams();
    if (path) qs.set('path', path);
    if (normalized.files) qs.set('files', '1');
    if (normalized.models) qs.set('models', '1');
    if (normalized.ext && normalized.ext.length > 0) {
      qs.set('ext', normalized.ext.map((e) => e.replace(/^\./, '').toLowerCase()).join(','));
    }
    const res = await fetch(`/api/admin/local-models/fs?${qs.toString()}`);
    const body = await res.json().catch(() => null);
    if (!res.ok) throw new Error((body as { message?: string } | null)?.message || `HTTP ${res.status}`);
    return body as FsListingResponse;
  },

  /** Re-pair installed models with the drafters and projectors on disk. */
  async detectModelCompanions(): Promise<{ status: 'ok'; models: LocalInstalledModel[] }> {
    const res = await fetch('/api/admin/local-models/models/companions/detect', { method: 'POST' });
    const body = await res.json().catch(() => null);
    if (!res.ok) throw new Error((body as { message?: string } | null)?.message || `HTTP ${res.status}`);
    return body as { status: 'ok'; models: LocalInstalledModel[] };
  },

  /** Attach a projector / draft head / LoRA adapter / control vector to an
   *  installed model. Give EITHER a local path (copied into the models tree
   *  when it lives elsewhere) OR a Hub repo + file (downloaded through the
   *  verified pipeline). The backend reads the GGUF header and decides the
   *  role; `warnings` names the launches that would fail or do nothing. */
  async attachModelCompanion(
    modelId: string,
    input: { path?: string; repo?: string; file?: string; size?: number; sha256?: string },
  ): Promise<{
    status: 'ok';
    model: LocalInstalledModel;
    role: LocalInstalledCompanion['role'];
    path: string;
    already: boolean;
    warnings: string[];
  }> {
    const res = await fetch(`/api/admin/local-models/models/${encodeURIComponent(modelId)}/companions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
    const body = await res.json().catch(() => null);
    if (!res.ok || (body as { status?: string } | null)?.status === 'error') {
      const error = new Error((body as { message?: string } | null)?.message || `HTTP ${res.status}`);
      (error as Error & { code?: string }).code = (body as { code?: string } | null)?.code;
      throw error;
    }
    return body as {
      status: 'ok';
      model: LocalInstalledModel;
      role: LocalInstalledCompanion['role'];
      path: string;
      already: boolean;
      warnings: string[];
    };
  },

  /** Detach one companion (models-root-relative path) and reclaim its bytes. */
  async detachModelCompanion(modelId: string, path: string): Promise<{ status: 'ok'; model: LocalInstalledModel }> {
    const res = await fetch(
      `/api/admin/local-models/models/${encodeURIComponent(modelId)}/companions?path=${encodeURIComponent(path)}`,
      { method: 'DELETE' },
    );
    const body = await res.json().catch(() => null);
    if (!res.ok || (body as { status?: string } | null)?.status === 'error') {
      throw new Error((body as { message?: string } | null)?.message || `HTTP ${res.status}`);
    }
    return body as { status: 'ok'; model: LocalInstalledModel };
  },

  /** Inspect a hand-picked drafter before saving it into a model profile. */
  async inspectLocalDrafter(
    modelId: string,
    path: string,
    engine = 'llamacpp',
  ): Promise<{
    status: string;
    candidate?: LocalDraftCandidate;
    /** The engine's own profile writes for this pick (a plugin stores a mode
     *  word beside `draftModel`; llama.cpp keeps its `specType` spelling). */
    patch?: Record<string, string | null>;
    code?: string;
    message?: string;
  }> {
    const res = await fetch(`/api/admin/local-models/models/${encodeURIComponent(modelId)}/drafts/inspect`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ engine, path }),
    });
    const body = await res.json().catch(() => null);
    if (body && typeof body === 'object') {
      return body as { status: string; candidate?: LocalDraftCandidate; patch?: Record<string, string | null>; code?: string; message?: string };
    }
    return { status: 'error', message: `HTTP ${res.status}` };
  },

  /** Soft probe of known on-disk libraries (HuggingFace cache / LM Studio /
   *  Ollama) plus the background sync's last result. */
  async listLocalLibraries(): Promise<{ status: 'ok'; libraries: LocalLibrarySource[]; sync: LocalLibrarySyncState }> {
    const res = await fetch('/api/admin/local-models/libraries');
    const body = await res.json().catch(() => null);
    if (!res.ok) throw new Error((body as { message?: string } | null)?.message || `HTTP ${res.status}`);
    return body as { status: 'ok'; libraries: LocalLibrarySource[]; sync: LocalLibrarySyncState };
  },

  /** Scan every enabled library once. Refused while another run is in flight
   *  (409 `sync-running`) or when no source is enabled (`no-sources`). */
  async syncLocalLibraries(): Promise<{ status: 'ok'; sync: LocalLibrarySyncState }> {
    const res = await fetch('/api/admin/local-models/libraries/sync', { method: 'POST' });
    const body = await res.json().catch(() => null);
    if (!res.ok) {
      const err = body as { message?: string; code?: string } | null;
      const error = new Error(err?.message || `HTTP ${res.status}`) as Error & { code?: string };
      error.code = err?.code;
      throw error;
    }
    return body as { status: 'ok'; sync: LocalLibrarySyncState };
  },

  /** Import on-disk .gguf files (Path / HuggingFace cache / LM Studio /
   *  Ollama) into the registry. */
  async importLocalModels(
    path: string,
    source: LocalImportSource = 'path',
  ): Promise<LocalImportResponse> {
    const res = await fetch('/api/admin/local-models/models/import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(source === 'path' ? { source, path } : { source }),
    });
    const body = await res.json().catch(() => null);
    if (!res.ok) throw new Error((body as { message?: string } | null)?.message || `HTTP ${res.status}`);
    return body as LocalImportResponse;
  },

  /**
   * Download one repo file. NDJSON: `stage` + `progress` events, exactly one
   * `result`. A cancelled transfer keeps its staged bytes — the next call
   * resumes (same contract as the engine install).
   */
  async downloadHfModel(
    repo: string,
    filename: string,
    opts: { sha256?: string; size?: number; companions?: LocalHfCompanionInput[]; restart?: boolean; onEvent?: (event: LocalInstallProgress) => void; signal?: AbortSignal } = {},
  ): Promise<LocalModelDownloadResult> {
    const res = await fetch('/api/admin/local-models/models/download', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        repo,
        filename,
        ...(opts.sha256 ? { sha256: opts.sha256 } : {}),
        ...(opts.size ? { size: opts.size } : {}),
        ...(opts.companions && opts.companions.length > 0 ? { companions: opts.companions } : {}),
        ...(opts.restart ? { restart: true } : {}),
      }),
      signal: opts.signal,
    });
    return readModelDownloadStream(res, opts.onEvent);
  },

  /**
   * Download a split-weight group (all shards, shard 1 first). Same NDJSON
   * protocol as a single-file download, but progress reports cumulative
   * bytes across the whole group and the result registers ONE model.
   */
  async downloadHfModelGroup(
    repo: string,
    parts: Array<{ path: string; size?: number; sha256?: string }>,
    opts: { companions?: LocalHfCompanionInput[]; restart?: boolean; onEvent?: (event: LocalInstallProgress) => void; signal?: AbortSignal } = {},
  ): Promise<LocalModelDownloadResult> {
    const res = await fetch('/api/admin/local-models/models/download', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        repo,
        files: parts,
        ...(opts.companions && opts.companions.length > 0 ? { companions: opts.companions } : {}),
        ...(opts.restart ? { restart: true } : {}),
      }),
      signal: opts.signal,
    });
    return readModelDownloadStream(res, opts.onEvent);
  },

  /**
   * Download extra files (drafters / projectors / LoRA / control vectors)
   * ALONE — no weights, no registry row. Same NDJSON contract as a model
   * download; the bytes land where a later weights install fetches them, so
   * that install reuses them.
   */
  async downloadHfCompanions(
    repo: string,
    companions: LocalHfCompanionInput[],
    opts: { restart?: boolean; onEvent?: (event: LocalInstallProgress) => void; signal?: AbortSignal } = {},
  ): Promise<LocalModelDownloadResult> {
    const res = await fetch('/api/admin/local-models/models/companions/download', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ repo, companions, ...(opts.restart ? { restart: true } : {}) }),
      signal: opts.signal,
    });
    return readModelDownloadStream(res, opts.onEvent);
  },

  /** Which chosen companions are ALREADY on disk (verified) — the picker
   *  badges these and counts only the rest. Answer only; nothing is written. */
  async checkHfCompanions(
    repo: string,
    companions: Array<{ path: string; size?: number; sha256?: string; parts?: Array<{ path: string; size?: number; sha256?: string }> }>,
  ): Promise<{ status: 'ok'; files: Array<{ path: string; downloaded: boolean }> }> {
    const res = await fetch('/api/admin/local-models/models/companions/check', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ repo, companions }),
    });
    const body = await res.json().catch(() => null);
    if (!res.ok) throw new Error((body as { message?: string } | null)?.message || `HTTP ${res.status}`);
    return body as { status: 'ok'; files: Array<{ path: string; downloaded: boolean }> };
  },

  /** An engine's OWN model catalog (the committed table inside its
   *  package). `catalog: null` + `no-catalog` = this engine ships
   *  none. `catalogMeta` states whether the served table is the committed
   *  seed or a revalidated snapshot, and whether a background pass is due
   *  (ADR-0056). */
  async getLocalEngineCatalog(
    id: LocalEngineId,
    refresh?: boolean,
  ): Promise<{
    status: string;
    catalog: LocalEngineCatalog | null;
    /** Per-entry installability on THIS machine, only for the entries that
     *  cannot run (the gateway resolved the catalog's own `minEngine` /
     *  `requires` declarations). */
    gates?: LocalCatalogGates;
    code?: 'no-catalog';
    /** Diagnostic text for a genuinely unexpected failure (a thrown read). */
    message?: string;
    /** A failed forced refresh, reported over the still-served table. */
    refreshError?: string;
    /** Provenance and freshness of the served table. */
    catalogMeta?: LocalEngineCatalogMeta;
  }> {
    const res = await fetch(`/api/admin/local-models/engines/${encodeURIComponent(String(id))}/catalog${refresh ? '?refresh=1' : ''}`);
    const body = await res.json().catch(() => null);
    if (!res.ok) throw new Error((body as { message?: string } | null)?.message || `HTTP ${res.status}`);
    return body as {
      status: string;
      catalog: LocalEngineCatalog | null;
      gates?: LocalCatalogGates;
      code?: 'no-catalog';
      message?: string;
      refreshError?: string;
      catalogMeta?: LocalEngineCatalogMeta;
    };
  },

  /**
   * Install one catalog model: the engine's pinned files at the engine's commit,
   * verified against the engine's digests. Same NDJSON contract as the Hub
   * download; the transfer key is `model:<repo>/<shard 1>` so the strip can cancel it.
   */
  async downloadLocalCatalogModel(
    engineId: LocalEngineId,
    family: string,
    model: string,
    repo: string,
    opts: { includeMmproj?: boolean; attachments?: string[]; restart?: boolean; onEvent?: (event: LocalInstallProgress) => void; signal?: AbortSignal } = {},
  ): Promise<LocalModelDownloadResult> {
    const res = await fetch(
      `/api/admin/local-models/engines/${encodeURIComponent(String(engineId))}/catalog/download`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        // `repo` disambiguates size ids that repeat across repositories inside
        // one family (two `NVFP4` rows, 41.7 GiB vs 119.9 GiB). Sending only
        // the id used to download whichever row the backend found first.
        // `mmproj: false` leaves the vision projector on the Hub — the same
        // extra-file decision the Hub ladder offers. `attachments` carries the
        // ticked optional files (drafter sidecar, vision pack); absent =
        // everything pinned, the required roles are never filtered.
        body: JSON.stringify({
          family,
          model,
          repo,
          ...(opts.includeMmproj === false ? { mmproj: false } : {}),
          ...(opts.attachments ? { attachments: opts.attachments } : {}),
          ...(opts.restart ? { restart: true } : {}),
        }),
        signal: opts.signal,
      },
    );
    return readModelDownloadStream(res, opts.onEvent);
  },

  /** Re-run one model download from its persisted descriptor (resume after a
   *  page reload or explicit Pause). The gateway's Range reader continues the
   *  kept `.part`; nothing restarts from zero. */
  async runLocalTransferDescriptor(
    desc: LocalTransferDescriptor,
    opts: { onEvent?: (event: LocalInstallProgress) => void; signal?: AbortSignal; restart?: boolean } = {},
  ): Promise<LocalModelDownloadResult | LocalInstallResult> {
    switch (desc.kind) {
      case 'hf-model':
        return api.downloadHfModel(desc.repo, desc.filename, {
          ...(desc.size != null ? { size: desc.size } : {}),
          ...(desc.sha256 ? { sha256: desc.sha256 } : {}),
          ...(desc.companions && desc.companions.length > 0 ? { companions: desc.companions } : {}),
          ...opts,
        });
      case 'hf-group':
        return api.downloadHfModelGroup(desc.repo, desc.parts, {
          ...(desc.companions && desc.companions.length > 0 ? { companions: desc.companions } : {}),
          ...opts,
        });
      case 'hf-companions':
        return api.downloadHfCompanions(desc.repo, desc.companions, opts);
      case 'catalog-model':
        return api.downloadLocalCatalogModel(desc.engineId, desc.family, desc.model, desc.repo, {
          ...(desc.includeMmproj === false ? { includeMmproj: false } : {}),
          ...(desc.attachments ? { attachments: desc.attachments } : {}),
          ...opts,
        });
      case 'engine-install':
        return api.installLocalEngine(desc.engineId as LocalEngineId, {
          ...(desc.target ? { target: desc.target } : {}),
          ...(desc.version ? { version: desc.version } : {}),
          ...opts,
        });
      case 'engine-asset':
        return api.installLocalEngineAsset(desc.engineId as LocalEngineId, desc.asset, opts);
    }
  },

  /** Stop a live model transfer; staged bytes persist. */
  async cancelLocalTransfer(transferId: string): Promise<{ status: string; cancelled: boolean }> {
    const res = await fetch('/api/admin/local-models/engines/transfers/cancel', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ transferId }),
      keepalive: true,
    }).catch(() => null);
    if (!res) return { status: 'ok', cancelled: false };
    return (await res.json().catch(() => null)) ?? { status: 'ok', cancelled: false };
  },

  /** Live gateway-side transfers, for re-attaching progress bars after a page
   *  reload detached their NDJSON stream. `finished` briefly carries outcomes
   *  so a reattached bar can settle cleanly. */
  async activeLocalTransfers(): Promise<{
    status: string;
    transfers: Array<{
      transferId: string;
      phase: 'active';
      run: {
        stage: string;
        asset: string;
        downloaded: number;
        total: number;
        assetIndex: number;
        assetTotal: number;
        indeterminate?: boolean;
      };
      startedAt?: number;
      updatedAt?: number;
    }>;
    finished: Array<{
      transferId: string;
      phase: 'ok' | 'error' | 'cancelled';
      run?: {
        stage: string;
        asset: string;
        downloaded: number;
        total: number;
        assetIndex: number;
        assetTotal: number;
        indeterminate?: boolean;
      };
      endedAt?: number;
    }>;
  }> {
    const res = await fetch('/api/admin/local-models/engines/transfers');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json() as {
      status: string;
      transfers: Array<{
        transferId: string;
        phase: 'active';
        run: {
          stage: string;
          asset: string;
          downloaded: number;
          total: number;
          assetIndex: number;
          assetTotal: number;
          indeterminate?: boolean;
        };
        startedAt?: number;
        updatedAt?: number;
      }>;
      finished: Array<{
        transferId: string;
        phase: 'ok' | 'error' | 'cancelled';
        run?: {
          stage: string;
          asset: string;
          downloaded: number;
          total: number;
          assetIndex: number;
          assetTotal: number;
          indeterminate?: boolean;
        };
        endedAt?: number;
      }>;
    };
  },

  async removeLocalModel(id: string): Promise<LocalUninstallResponse> {
    const res = await fetch(`/api/admin/local-models/models/${encodeURIComponent(id)}`, { method: 'DELETE' });
    const body = await res.json().catch(() => null);
    if (!res.ok || body?.status === 'error') {
      return { status: 'error', message: (body as { message?: string } | null)?.message || `HTTP ${res.status}` };
    }
    return body as LocalUninstallResponse;
  },

  /** ---- Engine launch profiles (ADR-0044 §4 → ADR-0045) ----------------- */

  /** Enable / disable one model. `enabled: false` retires the gateway id
   *  (`local/<…>`) but keeps the file and the registry row. */
  async setLocalModelEnabled(
    id: string,
    enabled: boolean
  ): Promise<{ status: string; model?: LocalInstalledModel; code?: string; message?: string }> {
    const res = await fetch(`/api/admin/local-models/models/${encodeURIComponent(id)}/enabled`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled }),
    });
    return (await res.json().catch(() => ({ status: 'error', message: `HTTP ${res.status}` }))) as {
      status: string;
      model?: LocalInstalledModel;
      code?: string;
      message?: string;
    };
  },

  /** Set (or reset, with '') the name of one model (ADR-0044 §7). An empty
   *  value re-derives the automatic name — a record is never nameless. The
   *  answer carries the new gateway id plus every config spot still referencing
   *  the retired one (`references`). */
  async setLocalModelName(
    id: string,
    name: string
  ): Promise<{
    status: string;
    model?: LocalInstalledModel;
    gatewayId?: string;
    previousGatewayId?: string;
    references?: { kind: 'tier' | 'combo' | 'key' | 'setting'; ref: string }[];
    code?: string;
    message?: string;
  }> {
    const res = await fetch(`/api/admin/local-models/models/${encodeURIComponent(id)}/name`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name }),
    });
    return (await res.json().catch(() => ({ status: 'error', message: `HTTP ${res.status}` }))) as {
      status: string;
      model?: LocalInstalledModel;
      gatewayId?: string;
      previousGatewayId?: string;
      references?: { kind: 'tier' | 'combo' | 'key' | 'setting'; ref: string }[];
      code?: string;
      message?: string;
    };
  },

  /** Set one model's launch profile for one engine; the response carries the
   *  re-derived meta (`runnable` gains the engine the moment it is complete). */
  async setLocalEngineProfile(
    id: string,
    engine: LocalEngineId,
    profile: Record<string, unknown>
  ): Promise<{ status: string; model?: LocalInstalledModel; code?: string; message?: string }> {
    const res = await fetch(
      `/api/admin/local-models/models/${encodeURIComponent(id)}/profiles/${encodeURIComponent(String(engine))}`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ profile }),
      }
    );
    return (await res.json().catch(() => ({ status: 'error', message: `HTTP ${res.status}` }))) as {
      status: string;
      model?: LocalInstalledModel;
      code?: string;
      message?: string;
    };
  },

  /** Clear the profile — that engine leaves `runnable` with it. */
  async clearLocalEngineProfile(
    id: string,
    engine: LocalEngineId
  ): Promise<{ status: string; model?: LocalInstalledModel; message?: string }> {
    const res = await fetch(
      `/api/admin/local-models/models/${encodeURIComponent(id)}/profiles/${encodeURIComponent(String(engine))}`,
      { method: 'DELETE' }
    );
    return (await res.json().catch(() => ({ status: 'error', message: `HTTP ${res.status}` }))) as {
      status: string;
      model?: LocalInstalledModel;
      message?: string;
    };
  },

  /** ---- Local model runs (launch / stop / logs) ------------------------- */

  /** The automatic-layer-plan estimate for one model on one engine target. */
  async getLocalPlan(query: {
    modelId: string; engine?: string; target?: string; ctx?: number; kvq8?: boolean; ngl?: number; headroom?: boolean;
    /** Shared launch options the command preview must reflect (they change the argv). */
    extraArgs?: string[];
  }, signal?: AbortSignal): Promise<LocalPlanResponse> {
    const q = new URLSearchParams({ modelId: query.modelId });
    if (query.engine) q.set('engine', query.engine);
    if (query.target) q.set('target', query.target);
    if (query.ctx) q.set('ctx', String(query.ctx));
    if (query.ngl != null && query.ngl >= 0) q.set('ngl', String(query.ngl));
    if (query.kvq8 === false) q.set('kvq8', '0');
    if (query.headroom === false) q.set('headroom', '0');
    if (query.extraArgs?.length) q.set('extraArgs', query.extraArgs.join(' '));
    const res = await fetch(`/api/admin/local-models/plan?${q}`, { signal });
    const body = await res.json().catch(() => null);
    if (!res.ok) throw new Error((body as { message?: string } | null)?.message || `HTTP ${res.status}`);
    return body as LocalPlanResponse;
  },

  /** Smart launch recommender: asks each eligible engine's recommender for
   *  optimal inference options + profile, ranks candidates, and optionally
   *  persists the winning engine's profile atomically. */
  async recommendLocalLaunch(body: {
    modelId: string;
    mode?: 'balanced' | 'performance';
    engine?: string;
    target?: string;
    applyProfile?: boolean;
  }, signal?: AbortSignal): Promise<LocalSmartRecommendResponse> {
    const res = await fetch('/api/admin/local-models/recommend', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal,
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) throw new Error((data as { message?: string } | null)?.message || `HTTP ${res.status}`);
    return data as LocalSmartRecommendResponse;
  },

  async listLocalRuns(): Promise<LocalRunsResponse> {
    const res = await fetch('/api/admin/local-models/runs');
    const body = await res.json().catch(() => null);
    if (!res.ok) throw new Error((body as { message?: string } | null)?.message || `HTTP ${res.status}`);
    return body as LocalRunsResponse;
  },

  /** The monitor board (ADR-0046): every run with its gateway-side counters.
   *  Additive route — an older gateway 404s and the page says so. */
  async getLocalMonitor(): Promise<LocalMonitorResponse> {
    const res = await fetch('/api/admin/local-models/monitor');
    const body = await res.json().catch(() => null);
    // Carry the STATUS too: Fastify's 404 body says "Route GET:… not found" and
    // never the number, so the page's older-gateway detection needs the field.
    if (!res.ok) {
      throw Object.assign(
        new Error((body as { message?: string } | null)?.message || `HTTP ${res.status}`),
        { status: res.status }
      );
    }
    return body as LocalMonitorResponse;
  },

  /** Launch a model on an installed engine target; readiness is polled via
   *  listLocalRuns (model load can take minutes for large files).
   *  `forceHostRam` overrides the host-RAM gate (ADR-0055) after the console's
   *  explicit "start anyway" confirmation — never set it on a first attempt. */
  async startLocalRun(opts: { modelId: string; engine?: string; target?: string; forceHostRam?: boolean } & Partial<LocalRunOptions>): Promise<{ status: string; run?: LocalRun; code?: string; message?: string }> {
    const res = await fetch('/api/admin/local-models/runs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(opts),
    });
    const body = await res.json().catch(() => null);
    if (!res.ok) return { status: 'error', code: (body as { code?: string } | null)?.code, message: (body as { message?: string } | null)?.message || `HTTP ${res.status}` };
    return body as { status: string; run?: LocalRun };
  },

  /** Start "tune this model": a few measured candidate launches, the fastest
   *  kept and saved. Poll `getLocalTune` until `state` leaves `running`. */
  async startLocalTune(opts: {
    modelId: string;
    engine: string;
    /** The build target the run form has picked; absent = the engine's default. */
    target?: string;
    headroom?: boolean;
    /** Opt into the extra single-variable searches (currently the drafter). */
    axes?: { drafting?: boolean };
  }): Promise<{ status: string; job?: LocalTuneJob; code?: string; message?: string }> {
    const res = await fetch('/api/admin/local-models/tunes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(opts),
    });
    const body = await res.json().catch(() => null);
    if (!res.ok) {
      return { status: 'error', code: (body as { code?: string } | null)?.code, message: (body as { message?: string } | null)?.message || `HTTP ${res.status}` };
    }
    return body as { status: string; job: LocalTuneJob };
  },

  async getLocalTune(id: string): Promise<{ status: string; job?: LocalTuneJob; message?: string }> {
    const res = await fetch(`/api/admin/local-models/tunes/${encodeURIComponent(id)}`);
    const body = await res.json().catch(() => null);
    if (!res.ok) return { status: 'error', message: (body as { message?: string } | null)?.message || `HTTP ${res.status}` };
    return body as { status: string; job: LocalTuneJob };
  },

  /** The newest tune jobs, running first (the gateway keeps twenty). The run
   *  page reads this on load to REATTACH to a job a reload would otherwise
   *  orphan — a tune is a multi-minute GPU workload and its only Stop button is
   *  on that page. Older gateways 404 this additive route; the caller treats a
   *  null as "nothing to resume". */
  async listLocalTunes(): Promise<{ status: string; jobs: LocalTuneJob[] } | null> {
    const res = await fetch('/api/admin/local-models/tunes');
    if (!res.ok) return null;
    const body = await res.json().catch(() => null);
    if (!body || !Array.isArray((body as { jobs?: unknown }).jobs)) return null;
    return body as { status: string; jobs: LocalTuneJob[] };
  },

  async cancelLocalTune(id: string): Promise<{ status: string; message?: string }> {
    const res = await fetch(`/api/admin/local-models/tunes/${encodeURIComponent(id)}/cancel`, { method: 'POST' });
    const body = await res.json().catch(() => null);
    if (!res.ok) return { status: 'error', message: (body as { message?: string } | null)?.message || `HTTP ${res.status}` };
    return body as { status: string };
  },

  /** One fixed-prompt speed reading of a running model (the engine's own
   *  token count over wall time, not the plan's estimate). */
  async benchmarkLocalRun(id: string): Promise<{ status: string; result?: { tokens: number; ms: number; tokPerSec: number; stddev?: number; samples?: number[] }; code?: string; message?: string }> {
    const res = await fetch(`/api/admin/local-models/runs/${encodeURIComponent(id)}/benchmark`, { method: 'POST' });
    const body = await res.json().catch(() => null);
    if (!res.ok) {
      return { status: 'error', code: (body as { code?: string } | null)?.code, message: (body as { message?: string } | null)?.message || `HTTP ${res.status}` };
    }
    return body as { status: string; result: { tokens: number; ms: number; tokPerSec: number; stddev?: number; samples?: number[] } };
  },

  async stopLocalRun(id: string): Promise<{ status: string; message?: string }> {
    const res = await fetch(`/api/admin/local-models/runs/${encodeURIComponent(id)}/stop`, { method: 'POST' });
    const body = await res.json().catch(() => null);
    if (!res.ok) return { status: 'error', message: (body as { message?: string } | null)?.message || `HTTP ${res.status}` };
    return body as { status: string };
  },

  async getLocalRunLogs(id: string, limit = 300): Promise<{ status: string; lines: LocalRunLogLine[] }> {
    const res = await fetch(`/api/admin/local-models/runs/${encodeURIComponent(id)}/logs?limit=${limit}`);
    const body = await res.json().catch(() => null);
    if (!res.ok) throw new Error((body as { message?: string } | null)?.message || `HTTP ${res.status}`);
    return body as { status: string; lines: LocalRunLogLine[] };
  },

  /** Clear ONE run's transcript (ring + snapshot). The record stays; a live
   *  run keeps capturing new output. */
  async clearLocalRunLogs(id: string): Promise<void> {
    const res = await fetch(`/api/admin/local-models/runs/${encodeURIComponent(id)}/logs`, { method: 'DELETE' });
    if (!res.ok) {
      const body = await res.json().catch(() => null);
      throw new Error((body as { message?: string } | null)?.message || `HTTP ${res.status}`);
    }
  },

  /** Drop ended run records from the registry (live runs are untouched). */
  async pruneLocalRuns(): Promise<{ status: string; pruned: number }> {
    const res = await fetch('/api/admin/local-models/runs', { method: 'DELETE' });
    return (await res.json().catch(() => null)) ?? { status: 'error', pruned: 0 };
  },

  /** Drop ONE ended run record. A live run answers 409 `run-live`; a record
   *  already gone answers 404 `not-found` (the board drops the stale row). */
  async deleteLocalRun(id: string): Promise<{ status: string; code?: string; error?: string }> {
    const res = await fetch(`/api/admin/local-models/runs/${encodeURIComponent(id)}`, { method: 'DELETE' });
    const body = await res.json().catch(() => null);
    return (body as { status: string; code?: string; error?: string } | null) ?? { status: 'error', code: 'network' };
  },

  /** Start an engine build job (ADR-0045 §9) — the engine builds the launch
   *  input it derives (the pack) with its own tooling. */
  async startLocalBuild(opts: { modelId: string; engine: string }): Promise<{ status: string; job?: LocalBuildJob; code?: string; message?: string }> {
    const res = await fetch('/api/admin/local-models/builds', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(opts),
    });
    const body = await res.json().catch(() => null);
    if (!res.ok) return { status: 'error', code: (body as { code?: string } | null)?.code, message: (body as { message?: string } | null)?.message || `HTTP ${res.status}` };
    return body as { status: string; job?: LocalBuildJob };
  },

  async listLocalBuilds(): Promise<{ status: string; jobs: LocalBuildJob[] }> {
    const res = await fetch('/api/admin/local-models/builds');
    const body = await res.json().catch(() => null);
    if (!res.ok) throw new Error((body as { message?: string } | null)?.message || `HTTP ${res.status}`);
    return body as { status: string; jobs: LocalBuildJob[] };
  },

  async getLocalBuildLogs(id: string, limit = 300): Promise<{ status: string; lines: LocalRunLogLine[] }> {
    const res = await fetch(`/api/admin/local-models/builds/${encodeURIComponent(id)}/logs?limit=${limit}`);
    const body = await res.json().catch(() => null);
    if (!res.ok) throw new Error((body as { message?: string } | null)?.message || `HTTP ${res.status}`);
    return body as { status: string; lines: LocalRunLogLine[] };
  },
};

/**
 * One engine build job (ADR-0045 §9) — mirrors the backend's BuildJob: a build
 * is not a run (no port, no health); it writes the launch input and finishes.
 */
export interface LocalBuildJob {
  id: string;
  modelId: string;
  engine: string;
  status: 'building' | 'done' | 'failed';
  startedAt: number;
  finishedAt?: number;
  error?: string;
  /** Machine-readable class of `error` (backend `BuildJob.errorCode`). */
  errorCode?: string;
}

export interface ApiKeyModelAccess {
  mode: 'allow' | 'deny';
  models: string[];
}

/**
 * Mirrors backend config/types.ts `RateLimitRule` (contract name kept 1:1):
 * one sliding-window rule. `window` is a duration string (30s / 5m / 1h / 1d);
 * each countable set (requests / tokens / costUsd) is an INDEPENDENT
 * constraint; any full window denies (inbound: 429 + Retry-After).
 */
export interface RateLimitRule {
  window: string;
  requests?: number;
  tokens?: number;
  costUsd?: number;
}

export interface ApiKeyItem {
  id: string;
  name: string;
  key: string;
  enabled: boolean;
  createdAt: string;
  expiresAt?: string;
  description?: string;
  modelAccess?: ApiKeyModelAccess;
  limits?: RateLimitRule[];
}

// ---------------------------------------------------------------------------
// Console webAuth (username/password login for /admin)
// Mirrors backend GET /api/admin/auth/config (passwordHash never leaves the server)
// ---------------------------------------------------------------------------

export interface WebAuthStatus {
  active: boolean; // console requires login (enabled or forced by non-loopback bind)
  forced: boolean; // forced on because the gateway binds a non-loopback host
  enabled: boolean; // explicit config toggle
  hasPassword?: boolean; // session probe only: a console password is set (key reveal available)
}

export interface AuthSessionResponse {
  status: string;
  webAuth: WebAuthStatus;
  authenticated: boolean;
}

export interface WebAuthConfigView extends WebAuthStatus {
  username: string;
  hasPassword: boolean;
  host: string;
}

// ---------------------------------------------------------------------------
// Plugin management (model-service plugins installed by the operator)
// ---------------------------------------------------------------------------

export interface PluginProviderPresetInfo {
  presetId: string;
  providerId: string;
  displayName: string;
  npm: string;
  baseUrl: string;
  description?: string;
}

/** Mirrors backend `PluginView.clientText` (manifest `clientText`): the package's
 *  own presentation copy for its client hook, per locale or plain string.
 *  `errors` keys are the adapter's emitted `reasonCode` spellings; `family`
 *  keys are snake_case (product_count, ca, ca_imported, …). */
export interface PluginClientText {
  setupOk?: string | Record<string, string>;
  teardownOk?: string | Record<string, string>;
  hint?: string | Record<string, string>;
  errors?: Record<string, string | Record<string, string>>;
  family?: Record<string, string | Record<string, string>>;
}

/** One release note of a plugin's manifest `changelog` (presentation only).
 *  `notes` is a plain string or a locale map; the console renders it as markdown
 *  and keys rows by `version`. */
export interface PluginChangelogEntry {
  version: string;
  /** `YYYY-MM-DD`; absent = undated entry. */
  date?: string;
  notes: string | Record<string, string>;
}

export interface PluginAxisApiWindow {
  min: number;
  current: number;
}

export interface PluginViewInfo {
  id: string;
  name: string;
  version: string;
  /** Summary plugin contract version (backend `PluginView.apiVersion`, ADR-0036). */
  apiVersion?: number;
  /** Per-axis contract versions declared by this package (ADR-0036 Amendment 6). */
  apiVersions?: Record<string, number>;
  /** Primary part type (`types[0]`) — keep reading this for a single label. */
  type: string;
  /** Every extension axis this package occupies, manifest order (ADR-0028).
   *  A multi-part package renders one label per entry. */
  types?: string[];
  wires: string[];

  description?: string | Record<string, string>;
  /** Package-declared warning texts, keyed by the advisory code it emits. */
  warningLabels?: Record<string, string | Record<string, string>>;
  /** Package-declared client copy (manifest `clientText`): setup/teardown toasts,
   *  per-reasonCode errors, hook hint and family (multi-product) strings. */
  clientText?: PluginClientText;
  /** Release history from the manifest, in declared (newest-first) order. */
  changelog?: PluginChangelogEntry[];
  presets?: PluginProviderPresetInfo[];
  /** Logo asset inside the package (manifest-declared relative path; served at
   *  /api/admin/plugins/:id/logo — mirrors backend PluginView). */
  logo?: string;
  source: 'dev' | 'packaged';
  path: string;
  loaded: boolean;
  /** Wall-clock ms when the backend imported this plugin's code (mirrors backend PluginView). */
  loadedAt?: number;
  error?: string;
  disabled?: boolean;
  /** Set by the loader when this gateway's plugin ENGINE refuses the package
   *  (`apiVersion` contract mismatch, ADR-0036). The row is
   *  `disabled` and carries the refusal in `error`: it answers no traffic, and
   *  its fix is an upgrade of either side — nothing the operator can toggle
   *  here, so the drawer hides the disable/enable actions for it. */
  incompatible?: boolean;
  /** What the package's own `environment()` reported on the last probe
   *  (ADR-0042) — a SOFT advisory axis, separate from `incompatible`: a
   *  machine-side prerequisite may be absent while the package itself loads and
   *  works for everything that does not need it. Nothing here can stop a
   *  package from loading; `acknowledged` marks a code the operator dismissed
   *  for THIS version. `checkedAt` lets the panel say "checked N minutes ago"
   *  instead of presenting a cached answer as live truth. */
  environment?: PluginEnvironmentStateView;
}

/** One package's last environment answer (mirrors backend
 *  `PluginEnvironmentState`). */
export interface PluginEnvironmentStateView {
  reports: Array<{
    /** A key of this package's `warningLabels`. */
    code: string;
    status?: 'present' | 'missing' | 'outdated' | 'unsupported' | 'unknown';
    params?: Record<string, string>;
    /** The operator dismissed this code for the installed version. */
    acknowledged?: boolean;
  }>;
  checkedAt: number;
  /** Served from cache after an expired refresh — the previous probe's answer. */
  stale?: boolean;
}

/** One package's environment probe answers, keyed by plugin id (ADR-0042). */
export interface PluginEnvironmentMap {
  [id: string]: PluginEnvironmentStateView;
}

// ---------------------------------------------------------------------------
// Plugin marketplace (ADR-0037) — mirrors backend/src/plugins/market.ts
// ---------------------------------------------------------------------------

/** Where the market's registry came from. */
export interface PluginMarketRegistrySource {
  file: string;
  /** `env` / `home` / `repo` — the precedence tier that answered. */
  origin: 'env' | 'home' | 'repo';
}

/** Why the market could not be read at all (no registry / malformed / empty). */
export interface PluginMarketProblem {
  code: 'no-registry' | 'malformed-registry' | 'empty-registry' | 'egress-unavailable';
  message: string;
  tried: string[];
}

/** Where an installable package lives. */
export interface PluginMarketPackage {
  url: string;
  version?: string;
  kind: 'release' | 'repo';
}

/** The installed package of the same id, as a market card needs it. */
export interface PluginMarketInstalledState {
  version: string;
  loaded: boolean;
  disabled: boolean;
  incompatible: boolean;
  updateAvailable: boolean;
}

/** One card of the plugin marketplace (backend `PluginMarketRow`). */
export interface PluginMarketRow {
  /** Stable card key — `<repo>@<subdir>`. */
  key: string;
  repo: string;
  ref?: string;
  subdir?: string;
  url: string;
  id?: string;
  name?: string;
  version?: string;
  apiVersion?: number;
  apiVersions?: Record<string, number>;
  description?: string | Record<string, string>;
  types?: string[];
  wires?: string[];
  hosts?: string[];
  changelog?: PluginChangelogEntry[];
  presets?: PluginProviderPresetInfo[];
  logo?: boolean;
  /** GitHub stars; `null` = the source states none (never "zero"). */
  stars: number | null;
  updatedAt?: string;
  /** False when this gateway's engine could not run the package. */
  compatible?: boolean;
  incompatibleReason?: string;
  /** `release` = download the published zip; `code` = build from repository source. */
  method: PluginMarketMethod;
  /** Which registry this card came from — `official` (the committed list) or
   *  `source` (found by a scan). The console badges an official card. */
  origin?: PluginMarketOrigin;
  /** A `source` card's source label (else target) — shown instead of a generic
   *  "source" badge, because the useful answer is WHICH source. */
  originLabel?: string;
  /** `code` only: whether `git` + `bun` are present on this machine. */
  buildReady?: boolean;
  /** `code` only: the branch a "latest source" build pins to. */
  codeBranch?: string;
  /** `code` only: version tags, newest first — the older versions on offer. */
  codeTags?: string[];
  /** The version an UPGRADE would land when the entry pins a `code` ref (the
   *  card's own `version` describes the pin; an upgrade follows the branch). */
  upgradeVersion?: string;
  package?: PluginMarketPackage;
  packageError?: string;
  /** SAME-ID COLLISION: another repository in this market declares the same
   *  plugin `id`. The id is the install identity, so either install would replace
   *  the other — the console disables Install and names the peers. */
  conflict?: { id: string; repos: string[] };
  installed?: PluginMarketInstalledState;
  error?: string;
  fetchedAt: number;
}

/** How a registry entry is installed (mirrors backend `PluginInstallMethod`). */
export type PluginMarketMethod = 'code' | 'release';

/** ONE monitored plugin: installed, and its repository has a newer version. */
export interface PluginUpdateInfo {
  id: string;
  name: string;
  installedVersion: string;
  availableVersion: string;
  repo: string;
  subdir?: string;
  method: PluginMarketMethod;
  /** `code` only: the ref an upgrade would rebuild from. */
  ref?: string;
  /** `code` only: whether the rebuild can run on this machine. */
  buildReady?: boolean;
  row: PluginMarketRow;
}

/** The version monitor (backend `checkPluginUpdates`). */
export interface PluginUpdateSnapshot {
  status: string;
  updates: PluginUpdateInfo[];
  upToDate: Array<{ id: string; name: string; version: string; repo?: string }>;
  /** Installed plugins no registry entry describes — not monitorable. */
  unmonitored: Array<{ id: string; name: string; version: string }>;
  /** Set when the market could not be read at all. */
  problem?: { code: string; message: string };
  stale: boolean;
  checkedAt: number;
}

/** One result of a bulk upgrade run. */
export interface PluginUpgradeResult {
  id: string;
  ok: boolean;
  from: string;
  to: string;
  error?: string;
}

export interface PluginMarketSnapshot {
  status: string;
  /** The egress this read (and any install following it) uses. */
  egress: PluginMarketEgress;
  registry?: PluginMarketRegistrySource;
  problem?: PluginMarketProblem;
  rows: PluginMarketRow[];
  fetchedAt?: number;
  stale: boolean;
  /** The OFFICIAL registry pull, when it is on (ADR-0037 §12). */
  registrySync?: PluginMarketRegistrySync & { url: string };
}

/** Where a market read goes out (`<ocrHome>/plugins/market.json`). */
export type PluginMarketEgress = 'direct' | 'proxy';

/** The market's persisted setting (mirrors backend `MarketSettings`, with the
 *  source rows MASKED: the stored shape carries the token value and never leaves
 *  the backend, ADR-0037 §8). */
export interface PluginMarketSettings {
  status?: string;
  egress: PluginMarketEgress;
  /** The sources a sync scans, as the console may see them. Empty = nothing to scan. */
  sources: PluginMarketSourceView[];
  /** The official registry URL the gateway pulls (ADR-0037 §12). A CONSTANT on
   *  the backend — shown here, never accepted from the console. The retired
   *  editable field's name (`registryUrl`) is deliberately not reused. */
  officialRegistryUrl?: string;
  /** Whether the official pull is on. Operator opt-out; absent on an older
   *  backend means ON (the shipped default). */
  registrySyncEnabled?: boolean;
  /** The file a successful pull overwrites (display only). */
  registryFile?: string;
  registrySync?: PluginMarketRegistrySync;
  path?: string;
}

/** What the last official-registry pull did (backend `RegistrySyncState`). */
export interface PluginMarketRegistrySync {
  /** The URL the last attempt used. */
  url?: string;
  /** ISO time of the last successful write or 304 revalidation. */
  syncedAt?: string;
  /** The registry file the pull writes. */
  file: string;
  /** Why the last attempt failed. A failure never blanks the market — the file
   *  already on disk keeps serving — so this is shown as a note, not an error. */
  lastError?: string;
  lastErrorAt?: string;
}

/** Which registry a card came from: `official` = the committed registry,
 *  `source` = found by scanning a configured source. */
export type PluginMarketOrigin = 'official' | 'source';

/** The index a scan produced (backend `source-index.ts`). */
export interface PluginMarketSourceIndexEntry {
  repo: string;
  id: string;
  name?: string;
  version?: string;
  description?: string | Record<string, string>;
  ok: boolean;
  /** The source that found it (label, else target). */
  via?: string;
}

/** One source's outcome on the last scan (mirrors backend `SourceScanOutcome`).
 *  Reachability is a property of the ROW, so the console reads it here instead of
 *  running a separate probe: the scan already asked GitHub once per source. */
export interface PluginMarketSourceScanOutcome {
  target: string;
  label?: string;
  authenticated: boolean;
  scanned: number;
  found: number;
  notPlugins: number;
  /** Visible in the listing but NOT readable (`403`): a permission answer, never
   *  "not a plugin". The token can see the name while `Contents` stays No access. */
  forbidden?: number;
  /** The repositories behind `forbidden`, so the fix names them. */
  forbiddenRepos?: string[];
  /** A source-level failure (`401` expired, `404` not visible), else absent. */
  error?: string;
}

export interface PluginMarketSourceIndexState {
  state: 'ready' | 'not-built';
  builtAt?: string;
  count?: number;
  scanned?: number;
  skipped?: number;
  /** Visible but NOT a plugin (readable, no usable plugin.json). */
  notPlugins?: number;
  /** Visible but not readable (`403`) — a permission answer, not "no manifest". */
  forbidden?: number;
  label?: string;
  source?: 'file' | 'env' | 'none';
  /** How many sources the union was built from. */
  sourceCount?: number;
  /** Per-source outcome of the scan that wrote this index, keyed by `target`. */
  sources?: PluginMarketSourceScanOutcome[];
  entries?: PluginMarketSourceIndexEntry[];
}
/** ONE configured SOURCE (ADR-0037 §9/§11), masked when it carries a token.
 *  A source is a SCOPE first and a token second: the token is optional, and an
 *  empty one means "public repositories only". */
export interface PluginMarketSourceView {
  /** `owner`, `owner/repo` or `owner/pattern*`. */
  target: string;
  label?: string;
  addedAt?: string;
  /** Whether this row carries its own token. */
  authenticated: boolean;
  /** `github_pat_…abcd` when authenticated; the value never leaves the backend. */
  hint?: string;
}

export interface PluginMarketSources {
  status?: string;
  sources: PluginMarketSourceView[];
}

/** One operator-facing plugin setting, mirroring backend/src/plugins/types.ts. */
export interface PluginConfigFieldInfo {
  key: string;
  type: 'string' | 'number' | 'boolean' | 'string[]' | 'enum';
  /** Per-type fallback when the stored value is unset or fails validation. */
  default?: string | number | boolean | string[];
  /** number: inclusive bounds. */
  min?: number;
  max?: number;
  /** enum: the allowed values. */
  values?: string[];
  /** enum: value → display label (same string-or-locale-map convention as
   *  `title`). An unlabeled value renders as the raw value. */
  enumLabels?: Record<string, string | Record<string, string>>;
  /** Widget from the closed console vocabulary (mirrors backend
   *  `PluginConfigControl`). Omitted = the type's default control. */
  control?: 'text' | 'textarea' | 'model' | 'models' | 'mappings' | 'segmented' | 'apiKey';
  /** Id of the plugin's `configSections` entry this field belongs to; omitted =
   *  the leading ungrouped block. */
  section?: string;
  /** Display-only predicate: render this field only while the referenced field
   *  holds one of the listed values (exactly one of `equals` / `in`). Hidden
   *  fields keep their draft value, so a mode toggle never discards input. */
  visibleWhen?: { key: string; equals?: string | boolean; in?: (string | boolean)[] };
  /** Quick-mode marker: shown in the settings drawer's QUICK view; without it
   *  the field renders only in the ADVANCED view. A schema with no `essential`
   *  field has no quick view at all (display-only, like `visibleWhen`). */
  essential?: boolean;
  /** Locale map keyed by BCP-47 ('zh-CN'), like the manifest description. */
  title?: string | Record<string, string>;
  desc?: string | Record<string, string>;
  /** `drawer` (default), `card` (edited on the Client Hub card) or `none`. */
  placement?: 'drawer' | 'card' | 'none';
}

/** One declared group of plugin settings (mirrors backend
 *  `PluginConfigSection`). Fields reference it by id; the heading lives here so
 *  it is declared exactly once. `advanced` starts the group collapsed. */
export interface PluginConfigSectionInfo {
  id: string;
  title?: string | Record<string, string>;
  /** Optional hint under the heading (rendered as an info tip). */
  desc?: string | Record<string, string>;
  advanced?: boolean;
}

// ---------------------------------------------------------------------------
// Provider management (defs file `providers` map + bound credential store)
// ---------------------------------------------------------------------------

export interface ProtocolVocabularyEntry {
  /** Canonical OCR protocol id (the dropdown value). */
  alias: string;
  /** Same id — kept for readers that address the legacy field name. */
  package: string;
  /** Resolved wire — informational; authoritative in the backend's wireFor(). */
  wire: string;
  /** UI dropdown order (ascending). */
  order: number;
  /** The wire routes with NO OCR credential (its plugin declares a login-less
   *  method), so a provider on it takes no key. Optional: the offline fallback
   *  mirror carries no plugin rows, and an absent flag means "a key is needed". */
  credentialless?: boolean;
}
/** Process-lifetime cache — the vocabulary is boot-scoped backend data. */
let protocolVocabularyCache: ProtocolVocabularyEntry[] | null = null;

export interface OpenCodeProviderView {
  id: string;
  name?: string;
  protocols?: string[];
  baseURL?: string;
  /** Def-level custom headers (options.headers) — edit-dialog prefill; never secrets. */
  headers?: Record<string, string>;
  models: string[];
  /** DYNAMIC custom tag — derived from builtin-catalog coverage at aggregation time, never stored. */
  custom: boolean;
  /** Explicit node in providers.json — the delete-confirm branch signal; narrower than `custom` (catalog absence also sets custom). */
  defNode: boolean;
  /** Per-provider auto-pull whitelist glob (catalog.autoPullPatterns) — edit-dialog prefill. */
  autoPullPattern?: string;
  logo?: string;
  priceFrom?: number;
  modelsCount?: number;
  /** Owning plugin id when the def was registered by a plugin preset —
   *  provenance for the Connected-tab origin filter (backend ledger join). */
  pluginOrigin?: string;
  /** Operator takedown (GLOBAL disabled-providers ledger): the card stays
   *  listed, but the provider contributes nothing to the routing pool. */
  disabled?: boolean;
  /** Operator note attached at takedown time — display only. */
  disabledReason?: string;
  auth: {
    connected: boolean;
    type?: 'api' | 'oauth' | 'wellknown';
    keyMasked?: string;
    inline?: boolean;
  };
  /** Plugin-declared credential methods. Empty array = the plugin owns login. */
  authTypes?: PluginAuthType[];
  /** Already-localized how-to line from the owning preset. */
  keyHint?: string;
}

export interface OpenCodeCatalogProvider {
  id: string;
  name: string;
  logo?: string;
  protocols?: string[];
  api?: string;
  baseURL?: string;
  doc?: string;
  env?: string[];
  custom: boolean;
  connected: boolean;
  /** Plugin wire declares a console web-authorization (device login) — the
   *  connect card offers it through the auth-method picker. */
  webLogin?: boolean;
  /** The plugin's web-login also accepts a manually pasted token (off-box
   *  authorization) — the dialog shows the paste box. */
  webLoginSubmit?: boolean;
  /** Plugin-declared credential methods in display order; the FIRST entry is
   *  the dialog's default selection. `none` connects with no credential,
   *  `webLogin` is the web tab, `key` is the key form. Absent = legacy
   *  behavior (key first, web tab after it when webLogin is set). */
  authTypes?: PluginAuthType[];
  /** Plugin-provided how-to hint (already localized server-side) rendered
   *  above the key form in the add-credential dialog — "where to get this
   *  key" guidance or fallback-tab explanation. Mirrors the preset keyHint. */
  keyHint?: string;
  /** Owning plugin id when the def was registered by a plugin preset —
   *  provenance for the catalog tag/filter (backend ledger join). */
  pluginOrigin?: string;
  sources: string[];
  modelCount: number;
  priceFrom?: number;
}

/** One remote catalog source (config def + live sync state) — mirrors backend CatalogSourceView. */
export interface CatalogSourceView {
  id: string;
  type: 'provider-catalog' | 'model-list' | 'openai-compatible' | 'custom';
  url: string;
  enabled: boolean;
  priority: number;
  /** mandatory baseline (models.dev) — locked against removal/disabling */
  builtin: boolean;
  origin: 'network' | 'cache' | 'stale' | 'none';
  /** last successful sync (epoch ms) */
  fetchedAt?: number;
  lastError?: string;
  records: number;
}

export interface CatalogSourceDataModelRecord {
  id: string;
  name?: string;
  protocols?: string[];
  /** models.dev `type` — 'chat' (default) vs image/embedding/speech/… */
  type?: string;
  reasoning?: boolean;
  tool_call?: boolean;
  temperature?: boolean;
  defaultEffort?: string;
  reasoningOptions?: { type: string; values?: string[]; min?: number }[];
  variants?: { id: string; effort: string }[];
  interleaved?: { field?: string };
  structured_output?: boolean;
  status?: string;
  description?: string;
  family?: string;
  release_date?: string;
  last_updated?: string;
  open_weights?: boolean;
  knowledge?: string;
  canonical_model_id?: string;
  experimental?: Record<string, unknown>;
  modalities?: { input?: string[]; output?: string[] };
  cost?: { input?: number; output?: number; cache_read?: number; cache_write?: number };
  limit?: { context?: number; input?: number; output?: number };
  /** ocr view only: creating source of this model entry */
  source?: string;
  /** hidden from client-facing catalogs (overrides.json `disabled` / def-level flag) —
   *  kept in the aggregate, excluded from the routing pool at boot */
  disabled?: boolean;
}

/** Full aggregated catalog (catalogRepository.list()) — mirrors backend CatalogProviderRecord. */
export interface OcrCatalogProvider {
  id: string;
  name?: string;
  logo?: string;
  protocols?: string[];
  baseURL?: string;
  doc?: string;
  env?: string[];
  custom: boolean;
  connected: boolean;
  sources: string[];
  models: CatalogSourceDataModelRecord[];
}

export interface CatalogSourceDataProviderRecord {
  id: string;
  name?: string;
  protocols?: string[];
  api?: string;
  doc?: string;
  env?: string[];
  models?: CatalogSourceDataModelRecord[];
}

/** Payload behind the console "view data" dialog — mirrors backend sourceData(). */
export interface CatalogSourceDataResponse {
  status: string;
  source: CatalogSourceView;
  fetchedAt?: number;
  providers: CatalogSourceDataProviderRecord[];
  models: CatalogSourceDataModelRecord[];
}

export interface ProviderDefPayload {
  id: string;
  name?: string;
  protocols?: string[];
  baseURL?: string;
  apiKey?: string;
  headers?: Record<string, string>;
  models?: Record<string, any>;
  options?: Record<string, any>;
  /** Auto-pull whitelist glob (catalog.autoPullPatterns) — blank/empty string clears the entry. */
  pullPattern?: string;
}

/** Mirror of backend ProbeHintCode (opencode/probe.ts) — category labels,
 * never cause guesses or instructions (product rule 2026-10-14). */
export type ProbeHintCode =
  | 'regionBlocked'
  | 'authFailed'
  | 'protocolMismatch'
  | 'urlModelMismatch'
  | 'rateLimited'
  | 'upstreamError'
  | 'businessRejected'
  | 'endpointNotFound'
  /** Nothing was dialed: a model rule demanded the proxy and no endpoint is
   *  usable, so the dial was REFUSED (the fix is on the proxy page). */
  | 'egressRefused';

/** Result of the one-shot provider/model connectivity probe (POST .../test).
 * Mirror of backend ProbeResult (opencode/probe.ts) — machine fields only;
 * the console composes the localized display via composeProbeError().
 * HTTP failures carry no diagnosis text by design (product decision
 * 2026-10-14): status + echoed upstream body only. */
export interface TestProviderResult {
  status: string;
  ok: boolean;
  /** Wire id the probe actually spoke. Open on purpose: a wire is either a core
   *  shape or a plugin wire id, and the plugin half is derived from the loaded
   *  plugin registry (backend `providers/plugin-wires.ts`) — never a closed
   *  enum in this mirror. */
  kind?: string;
  model?: string;
  latencyMs?: number;
  authHint?: boolean;
  modelScoped?: boolean;
  httpStatus?: number;
  hintCode?: ProbeHintCode;
  transportCode?: 'timeout' | 'unreachable';
  transportUrl?: string;
  transportCause?: string;
  timeoutMs?: number;
  unroutableCode?: 'unknownPackage' | 'dedicatedTransport';
  unroutableNpm?: string;
  upstreamBody?: string;
  /**
   * Egress the probe ACTUALLY took (ADR-0018 / ADR-0022 vocabulary): `direct`
   * = the operator's model-scoped split did not select the proxy, `proxy` =
   * through the outbound proxy whose redacted origin rides in `egressProxy`.
   * Absent = UNKNOWN (nothing reported an egress — a plugin that owns its socket,
   * e.g. a spawned vendor daemon), never read as direct.
   *
   * `direct` is a statement about the SPLIT, not about the machine's address:
   * the runtime's own `fetch` still honours `HTTP_PROXY`/`HTTPS_PROXY` from the
   * environment, so a gateway launched behind such an export lands its direct
   * verdicts on that proxy.
   *
   * This is the ground truth behind the include/exclude split: a rule that
   * never matched this provider shows up here as `direct`.
   */
  egress?: 'direct' | 'proxy';
  egressProxy?: string;
  /** The dial was REFUSED before any socket existed (proxy DEMANDED, no usable
   *  endpoint). `egress` is absent then — nothing was dialed — and this flag
   *  carries what was asked for. */
  wantsProxy?: boolean;
  /** Provider-level rotation: candidates tried, in order (only when > 1). */
  triedModels?: string[];
  /** Credential rotation: masked rows tried, in order (only when > 1). */
  triedCredentials?: CredentialMeta[];
  /** Masked echo of the row that produced the verdict (addressed OR rotated). */
  credential?: CredentialMeta;
  provider?: string;
}

/** One protocol's answer from `POST /api/admin/protocol-detect`. Mirrors backend
 *  `opencode/probe.ts`: the probe asks each protocol's OWN dial endpoint
 *  (`/chat/completions`, `/responses`, `/v1/messages`, `/models/{m}:generateContent`,
 *  `/systemone`) with an unexecutable body, so a refusal still identifies the host.
 *  `present` — the mount answered as its own protocol; `absent` — route-level 404/405;
 *  `unknown` — no evidence (timeout, redirect, 5xx, or a foreign error shape). Keys are
 *  canonical OCR protocol ids (== wire ids, ADR-0033); plugin wires own their transport and
 *  are never dialed, so they are absent from the map. Insertion order is the core-wire
 *  declaration order, which `Object.keys` preserves. */
export type ProtocolVerdict = 'present' | 'absent' | 'unknown';
export type ProtocolPresenceMap = Record<string, ProtocolVerdict>;

export interface OpenCodeModelView {
  providerId: string;
  providerName?: string;
  logo?: string;
  custom: boolean;
  connected: boolean;
  id: string;
  name?: string;
  /**
   * The model `type` (models.dev's enum: chat/image/video/embedding/
   * reranking/decision/transcription/speech/realtime/extraction/audio).
   * Absent = `chat` (the documented default). This is the ADMISSION field: a
   * non-chat model never enters the text routing pool, so the list must be able
   * to show and filter it.
   */
  type?: string;
  attachment?: boolean;
  reasoning?: boolean;
  tool_call?: boolean;
  temperature?: boolean;
  modalities?: { input?: string[]; output?: string[] };
  cost?: { input?: number; output?: number; cache_read?: number; cache_write?: number };
  limit?: { context?: number; output?: number };
  /** true = a defs node maintains this physical model (the /models universe) */
  maintained: boolean;
  /** hidden from client-facing catalogs — kept on console pages, out of the pool */
  disabled?: boolean;
  /** provider-level operator takedown: listed (aggregate) but not routable */
  providerDisabled?: boolean;
  /** Price label under the saved `tiers.priceLabels` table (backend-computed). */
  priceLabel?: string;
  source: string;
}

/** Where a maintained model id is still referenced by config (mirrors
 *  backend opencode/model-references.ts). Advisory delete-confirm warning. */
export type ModelReference =
  | { kind: 'tier'; tier: string; pattern: string }
  | { kind: 'combo'; comboId: string }
  | { kind: 'apiKey'; keyId: string; keyName: string; mode: 'allow' | 'deny' }
  | { kind: 'judge' }
  | { kind: 'defaultModel'; field: string }
  | { kind: 'systemone' };

// -- Bound credential store — mirrors backend credentials/types.ts + factory.ts.
// Backend serves machine-readable codes ONLY; all user-visible copy lives in i18n.

/** Bound store kinds (credentials/types.ts StoreKind). opencode v1 is unsupported:
 *  a v1 machine binds `ocr`, badged `unsupported_version`. */
export type CredentialStoreKind = 'opencode-v2' | 'opencode-v2-readonly' | 'ocr';

// 'bind_failed' is a real wire value (factory.ts StoreDegradedCode): an unexpected
// crash during the bind lands on OcrStore and badges itself with this code.
// 'unsupported_version' = opencode v1 detected, so credentials live in the OCR store.
export type CredentialStoreDegradedCode =
  | 'db_unreadable'
  | 'unsupported_version'
  | 'cli_absent_db_present'
  | 'bind_failed';

export type CredentialExcludedReasonCode =
  | 'db_unreadable'
  | 'no_routable_credential'
  | 'reconcile_push_failed'
  | 'bind_failed';

export interface CredentialStoreCapabilities {
  multiCredential: boolean;
  activate: boolean;
  /** Backend supports reordering credentials (POST …/credentials/reorder). */
  reorder: boolean;
  /** Backend supports per-credential spread weights (POST …/credentials/:id/weight). */
  weight: boolean;
  rename: boolean;
  oauth: boolean;
  envVisible: boolean;
  /** Sink addresses credentials by a registered upstream integration id. */
  integrationScoped: boolean;
}

/** Masked, management-safe credential metadata — never raw key material. */
export interface CredentialMeta {
  id: string;
  providerId: string;
  label?: string;
  type: 'api' | 'oauth' | 'wellknown' | 'unknown';
  active: boolean;
  routable: boolean;
  keyHashPrefix?: string;
  maskedKey?: string;
  /**
   * This row carries the machine-login marker (`ocr:machine`), not a secret. Render it
   * with its own label instead of a mask, and withhold "copy key" — but every route
   * still applies: disabling or deleting it is how the operator closes that door.
   */
  machineLogin?: boolean;
  /**
   * Spread weight for the deterministic new-session hash spread (integers >= 1,
   * absent = 1). OCR-file rows carry it; opencode v2 rows never do.
   */
  weight?: number;
}

export interface CredentialOverview {
  providerId: string;
  total: number;
  routable: number;
  activeCredentialId: string | null;
  /** Per-provider masked detail joined in by the B2 console handler. */
  credentials?: CredentialHealth[];
}

/**
 * The health overlay every console credential list carries
 * (GET credential-store + all three per-credential write routes answer the same
 * shape, mirrors backend `CredentialHealth` in console.ts). Additive keys only:
 * masked `CredentialMeta` fields ride through untouched.
 */
export type CredentialHealth = CredentialMeta & {
  /** Administrative auth-failure flag; survives breaker resets (Decision 6). */
  suspect: boolean;
  /**
   * Operator takedown. Stronger than `suspect`: never set or lifted by runtime
   * evidence, survives cooldown/reconnect/Push, and excludes the credential from
   * selection, probing and model availability until the matching enable.
   */
  disabled: boolean;
  /** The operator's note attached at takedown time — present only when disabled. */
  disabledReason?: string;
  /** This credential's model-credential breakers currently OPEN (any model). */
  openModelBreakers: number;
  /** Latest OPEN breaker's cooldown end (epoch ms) — only present when openModelBreakers > 0. */
  cooldownUntilMs?: number;
  /** Outbound rate-limit rules active for THIS credential (config `credentials:` overlay). */
  limits?: RateLimitRule[];
  /**
   * Quota tracking overlay — present ONLY when the credential's
   * provider is COVERED (built-in table / code adapter / config entry).
   * Absence means "not covered", deliberately distinct from the `unverified`
   * badge ("covered, nothing probed yet"). Mirrors backend `CredentialQuotaView`.
   */
  quota?: CredentialQuotaView;
};

/** Four-state quota badge — mirrors backend `QuotaBadgeState`. */
export type QuotaBadgeState = 'probed' | 'declared' | 'unverified' | 'stale';

/** Snapshot provenance — mirrors backend `QuotaSource`. */
export type QuotaSource = 'probed' | 'measured' | 'declared' | 'forked';

/** One usage window — mirrors backend `QuotaWindow`. Absolute `used`/`total`
 *  in the window's own unit (v1 flattens currency), `remainingPct` 0..100,
 *  `resetAt` epoch ms, `unlimited` = no stated cap. */
export interface QuotaWindow {
  name: string;
  /** Machine-readable name identity for console i18n; absent = raw `name`. */
  nameCode?: string;
  /** Single argument for the coded name (hours, currency, model label, …). */
  nameArg?: string;
  used: number | null;
  total: number | null;
  remainingPct: number | null;
  resetAt: number | null;
  unlimited: boolean;
}

/** Raw last HTTP exchange for a quota credential — mirrors backend
 *  `LastProbeCapture`. Memory-only server-side (starts empty on restart). */
export interface LastProbeCapture {
  url: string;
  status?: number;
  ok: boolean;
  durationMs?: number;
  error?: 'network' | 'timeout';
  /** Mirror of backend `LastProbeCapture.detail`: one line naming the cause
   *  when no upstream body exists (transport throw / rejected credential
   *  chain), so the dialog never shows a bare "network failure". */
  detail?: string;
  body?: unknown;
}

/** Why the last probe attempt produced nothing — mirrors backend
 *  `QuotaProbeFailure`. Display-safe: reason + HTTP status + the upstream's own
 *  short message (never headers, never key material). */
/** Closed verdict vocabulary — mirrors backend `QuotaFailureVerdict`. Assigned
 *  server-side from STRUCTURED signals (HTTP status, envelope codes such as
 *  MiniMax `base_resp.status_code`, a declaration-table `refusalIf`), never
 *  from matching the upstream's sentence. */
export type QuotaFailureVerdict =
  | 'credential-rejected'
  | 'plan-inactive'
  | 'endpoint-gone'
  | 'rate-limited'
  | 'upstream-error'
  | 'unreadable'
  | 'unreachable'
  | 'timeout';

export interface QuotaProbeFailure {
  reason: 'network' | 'timeout' | 'status' | 'shape' | 'auth';
  /** Account-level conclusion the console translates; absent on records written
   *  by a build that predates it. */
  verdict?: QuotaFailureVerdict;
  /** Upstream's own code when it stated one (evidence only, never a gate). */
  upstreamCode?: string | number;
  statusCode?: number;
  message?: string;
  at: number;
}

/** Per-credential quota view riding the CredentialHealth overlay — mirrors backend
 *  `CredentialQuotaView`. Display-only: nothing here gates routing. */
export interface CredentialQuotaView {
  badge: QuotaBadgeState;
  source?: QuotaSource;
  plan?: string;
  windows: QuotaWindow[];
  verifiedAt?: number;
  lastFailureAt?: number;
  /** Recorded verdict of the last failed attempt (present even when the
   *  credential never produced a snapshot — that is the point). */
  lastFailure?: QuotaProbeFailure;
  /** Built-in id / `adapter:<id>` / config `override:<id>` — provenance label. */
  entryId?: string;
  /** Effective cache window (ms). */
  ttlMs?: number;
}

/** Attributed per-credential served usage (trace ring GROUP BY provider×prefix) —
 *  mirrors backend `ProviderCredentialQuotaRow.usage`. */
export interface ProviderCredentialQuotaUsage {
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  /** Cost of the requests that could be priced; see {@link unpricedRequests}. */
  costUsd: number;
  /** Turns of this credential whose model carried no price (excluded from `costUsd`). */
  unpricedRequests: number;
}

/** One connected (provider × credential) directory row — mirrors
 *  backend `ProviderCredentialQuotaRow` (GET /api/admin/quota). `covered` = live-plan
 *  coverage; `quota` present only when covered (or persisted by a previous
 *  lifetime); `usage` present only once turns have been attributed. */
export interface ProviderCredentialQuotaRow {
  providerId: string;
  openCodeBilling?: { observedCostUsd?: number; lastPaymentFailureAt?: number };
  keyHashPrefix: string;
  /** Operator-set credential name; absent = unnamed (render the masked key —
   *  the store id is never a display name). */
  label?: string;
  /** `maskSecret()` output — the readable identity when no label is set. */
  maskedKey?: string;
  /** This row IS the provider's own CLI login (`cli-login`): no stored row, no
   *  operator-set name, so the console renders its fixed localized name. */
  machineLogin?: boolean;
  covered: boolean;
  quota?: CredentialQuotaView;
  usage?: ProviderCredentialQuotaUsage;
}

/** A provider the release covers — mirrors backend coverage rows. */
export interface QuotaCoverageRow {
  providerId: string;
  kind: 'dsl' | 'adapter';
  entryId: string;
}

/** A rejected quotaProbes config entry — mirrors backend rejected rows. */
export interface QuotaRejectedRow {
  id: string;
  error: string;
}

/** One quota burn event — mirrors backend `QuotaEvent` (quota_events ledger). */
export interface QuotaEventRow {
  id: string;
  ts: number;
  providerId: string;
  keyHashPrefix?: string;
  modelId?: string;
  statusCode?: number;
  reason: string;
  reasonCode: 'quota-exhausted';
}

/** GET /api/admin/quota response — mirrors backend `CredentialQuotaView` family. */
export interface QuotaOverview {
  status: string;
  enabled: boolean;
  coverage: QuotaCoverageRow[];
  rejected: QuotaRejectedRow[];
  credentials: ProviderCredentialQuotaRow[];
  events: QuotaEventRow[];
}

/**
 * One live sliding-window constraint — mirrors backend `RateLimitSnapshotEntry`
 * (GET /api/admin/ratelimit). `subject` is the engine identity:
 * `apikey:<id>`, `credential:<provider>:<keyHashPrefix>`, or
 * `credential:<provider>:<keyHashPrefix>#<modelId>` for a credential × model
 * subject (which carries a cooldown and no window math).
 */
export interface RateLimitSnapshotEntry {
  subject: string;
  /** "1m/requests" style label echoing the YAML rule, or COOLDOWN_ONLY_RULE for a cooldown-only row. */
  rule: string;
  windowMs: number;
  countable: 'requests' | 'tokens' | 'costUsd';
  limit: number;
  used: number;
  /** ms until this constraint has slack (0 when below the cap). */
  retryAfterMs: number;
  /** Remaining ms of the subject's upstream throttle shaping cooldown (0 = none). Mirrors backend optional field. */
  cooldownMs?: number;
  /** Route-only display projection (never persisted): client key name for an
   *  inbound `apikey:<id>` subject, joined from the active auth keys at read
   *  time. Mirrors backend `RateLimitSnapshotEntry`. */
  apiKeyName?: string;
  /** Route-only display projection (never persisted): operator-set label of the
   *  credential an outbound `subject` names, joined from the provider's LIVE
   *  credential chain at read time — a rename shows on the next read. Absent =
   *  unlabeled or no longer in that chain (the console falls back to
   *  `credentialMaskedKey`, then `#prefix`). Mirrors backend
   *  `RateLimitSnapshotEntry`. */
  credentialLabel?: string;
  /** Route-only display projection: display-safe `maskSecret()` echo of the
   *  matched credential's key — shown when the credential has no operator label
   *  (fallback before `#prefix`) and included in the hover tooltip. */
  credentialMaskedKey?: string;
  /** Route-only display projection: true when the credential is this machine's
   *  own CLI login (fixed name, no operator label). */
  credentialMachineLogin?: boolean;
}

/** Mirrors backend `COOLDOWN_ONLY_RULE`: a row with no local rule, cooled by upstream evidence. */
export const COOLDOWN_ONLY_RULE = 'cooldown';

/**
 * One TRIGGERED rate-limit decision — mirrors backend `RateLimitEvent`
 * (GET /api/admin/ratelimit/events). `direction`/`kind` classify it:
 * inbound = client key hit a cap (denied / grace-admitted), outbound =
 * a credential window was capped (skipped / forced / shaped). Repeats of
 * the same subject+kind+rule fold into one entry (`count`, `lastTs`).
 */
export type RateLimitEventDirection = 'inbound' | 'outbound';

export type RateLimitEventKind = 'denied' | 'grace-admitted' | 'skipped' | 'forced' | 'shaped';

/** Mirrors backend `RateLimitNoteCode` — machine-readable discriminator for
 *  `note`; rendered via the code→t('rateLimitPage.note*') table. */
export type RateLimitNoteCode =
  | 'grace-wait'
  | 'grace-exhausted'
  | 'keep-bound'
  | 'last-candidate'
  | 'spread'
  | 'failover';

export interface RateLimitEvent {
  /** Stable row key (the durable mirror's UPSERT target) — display ignores it. */
  id: string;
  ts: number;
  lastTs: number;
  count: number;
  direction: RateLimitEventDirection;
  kind: RateLimitEventKind;
  subject: string;
  rule: string;
  limitedBy: 'requests' | 'tokens' | 'costUsd';
  /** Cap of the binding constraint at trigger time — the threshold the
   *  denying check compared against. Absent on events mirrored before
   *  thresholds were recorded (the console renders `—`). */
  limit?: number;
  /** Window usage of the binding constraint at trigger time, reservations
   *  included — the figure the denying check tested. Absent on older rows. */
  used?: number;
  retryAfterMs: number;
  apiKeyName?: string;
  provider?: string;
  keyHashPrefix?: string;
  model?: string;
  /** Route-only display projection (never persisted): operator-set label of the
   *  credential an outbound `subject` names, joined from the provider's LIVE
   *  credential chain at read time (same join as failure events). Absent =
   *  unlabeled or no longer in that chain (the console falls back to
   *  `credentialMaskedKey`, then `#prefix`). Mirrors backend `RateLimitEvent`. */
  credentialLabel?: string;
  /** Route-only display projection: display-safe `maskSecret()` echo of the
   *  matched credential's key — shown when the credential has no operator label
   *  (fallback before `#prefix`) and included in the hover tooltip. */
  credentialMaskedKey?: string;
  /** Route-only display projection: true when the credential is this machine's
   *  own CLI login (fixed name, no operator label). */
  credentialMachineLogin?: boolean;
  note?: string;
  noteCode?: RateLimitNoteCode;
  noteParams?: { ms?: number };
}

/**
 * One failed upstream MODEL CALL — mirrors backend `FailureEvent`
 * (GET /api/admin/failure-events). `role` splits serving-pool attempts from
 * decision wire calls; `keyHashPrefix` names the credential that served the
 * failed call (the model × credential axis — absent = no attributable
 * credential). Repeats
 * of the same model+provider+credential+errorClass+role fold into one entry
 * (`count`, `lastTs`) within the 10s coalescing window.
 */
export type FailureEventRole = 'serving' | 'judge' | 'probe';

/** Mirrors backend `FailureErrorClass`: the breaker classifier's category
 *  vocabulary plus TIMEOUT (decision deadline — no HTTP status to classify). */
export type FailureErrorClass =
  | 'QUOTA_EXHAUSTED'
  | 'AUTHENTICATION_ERROR'
  | 'RATE_LIMITED'
  | 'SERVICE_UNAVAILABLE'
  | 'CLIENT_ERROR'
  | 'MANUAL'
  | 'UNKNOWN'
  | 'TIMEOUT';

/** Mirrors backend `FailureScopeBasis`: what resolved the blast radius a
 *  failure's breaker verdict applied. */
export type FailureScopeBasis = 'classifier' | 'rule' | 'escalation';

export interface FailureEvent {
  /** Stable row key (the durable mirror's UPSERT target) — display ignores it. */
  id: string;
  ts: number;
  lastTs: number;
  count: number;
  model: string;
  provider: string;
  /** Display-safe credential prefix, ADR-0006 key-hash identity. */
  keyHashPrefix?: string;
  /** Operator-set label of `keyHashPrefix`, joined from the provider's LIVE
   *  credential chain by the GET route at read time (backend
   *  `FailureEvent.credentialLabel`). Absent = unlabeled, or the credential is
   *  no longer in that provider's chain — the console falls back to
   *  `credentialMaskedKey`, then `#prefix`. */
  credentialLabel?: string;
  /** Display-safe masked key of that credential (`maskSecret()` output) — shown
   *  when the credential has no operator label (fallback before `#prefix`) and
   *  included in the hover tooltip — backend `FailureEvent.credentialMaskedKey`.
   *  Absent when no chain entry matched. */
  credentialMaskedKey?: string;
  /** True when that credential is this machine's own CLI login (fixed name, no
   *  operator label) — backend `FailureEvent.credentialMachineLogin`. */
  credentialMachineLogin?: boolean;
  errorClass: FailureErrorClass;
  status?: number;
  message: string;
  role: FailureEventRole;
  sessionId?: string;
  /** Blast radius the breaker applied to this failure (mirrors backend
   *  `FailureEvent.tripScope`) — absent when the attempt never reached the breaker. */
  tripScope?: BreakerTripScope;
  /** What resolved `tripScope`: the classifier's own diagnosis, a rule override,
   *  or a multi-model 429 escalation. */
  tripBasis?: FailureScopeBasis;
}

/**
 * ReasonCodes of every credential-store write surface (console.ts
 * `capabilityRefusalBody` / `credentialNotFoundBody` / `mapStoreWriteFailure`,
 * shared by the per-credential routes and the provider connect/key/create ones).
 * `schema_mismatch` is deliberately absent: it exists only as a backend
 * StoreUnreadableError *reason*, and reaches the wire as `store_unreadable`.
 */
export type CredentialWriteReasonCode =
  | 'credential_not_found'
  | 'capability_unsupported'
  | 'integration_unmatched'
  | 'invalid_label'
  | 'invalid_reason'
  | 'no_key_identity'
  | 'store_readonly'
  | 'store_unreadable'
  | 'write_failed';

/**
 * ReasonCodes of the reveal route (console.ts
 * `credentialReveal`). The route ALSO surfaces the write table's codes through the
 * shared failure mapper (credential_not_found / capability_unsupported /
 * store_unreadable) — these three are its own pre-login vocabulary.
 */
export type CredentialRevealReasonCode = 'webauth_required' | 'invalid_password' | 'too_many_attempts';

/** 200 reply of activate / rename — `credentials` is the refreshed store truth. */
export interface CredentialWriteResponse {
  status: string;
  success: boolean;
  credential: CredentialHealth;
  credentials: CredentialHealth[];
}

/** 200 reply of disconnect (Decision 8: the credential itself is gone). */
export interface CredentialDisconnectResponse {
  status: string;
  success: boolean;
  disconnected: string;
  /** The deleted key material is anchored as a takedown: a pull-back lands parked, not routable. */
  takedownAnchored?: boolean;
  /** Client half of the revocation (`null` when disabled / no key material). */
  clientRevoke?: { clientId: string; result: string; detail?: string } | null;
  credentials: CredentialHealth[];
}

/** POST /api/admin/health/suspect-credentials/clear — `cleared:false` = nothing to lift. */
export interface SuspectCredentialClearResponse {
  status: string;
  provider: string;
  credential: string;
  cleared: boolean;
}

export interface CredentialVersionEvidence {
  cli: string | null;
  file: string | null;
  used: 'cli' | 'installed.version' | 'last-known-good' | 'db-present' | 'none';
  lastKnownGood: string | null;
}

export interface CredentialProbeResult {
  ok: boolean;
  kind: CredentialStoreKind;
  state: 'ready' | 'empty' | 'unreadable';
  degradedCode?: CredentialStoreDegradedCode;
  detail?: string;
  credentialCount: number;
}

export interface CredentialExcluded {
  provider: string;
  reasonCode: CredentialExcludedReasonCode;
  detail: string;
}

export interface CredentialStoreStatus {
  kind: CredentialStoreKind;
  capabilities: CredentialStoreCapabilities;
  /** null = bound cleanly (incl. the unbadged standalone 'ocr' landing). */
  degradedCode: CredentialStoreDegradedCode | null;
  evidence: CredentialVersionEvidence;
  excluded: CredentialExcluded[];
  credentials: CredentialOverview[];
  probeResult: CredentialProbeResult | null;
  credentialFile: string;
  boundAt: number;
  /**
   * Integration-scoped sinks only: the provider ids that accept credential
   * writes. ABSENT when not integration-scoped OR when the registry was
   * unreadable — consumers must treat absent as "unknown", never as "nothing
   * writable", so no affordance may be disabled on it.
   */
  integrations?: string[];
  detail?: string;
}

export interface CredentialReconcileEntry {
  provider: string;
  action: 'pushed' | 'deduped' | 'failed';
  reason?: string;
}

export interface CredentialReconcileSummary {
  doneAt: number;
  authWriteDisabled: boolean;
  entries: CredentialReconcileEntry[];
}

export interface CredentialStoreStatusResponse {
  status: string;
  store: CredentialStoreStatus;
  reconcile: CredentialReconcileSummary | null;
}

/** Precondition codes of the sync paths — mirrors backend SyncPrecondition. */
export type SyncPreconditionCode = 'client_absent' | 'client_unreadable' | 'service_unreachable';

/** One per-entry record of a sync run (masked metadata only — never key material). */
export interface CredentialSyncEntry {
  provider: string;
  action: 'pulled' | 'deduped' | 'failed' | 'pushed' | 'skipped';
  reason?: string;
}

/** One sync run outcome as recorded in credential-sync.json. */
export interface CredentialSyncOutcome {
  ok: boolean;
  precondition?: SyncPreconditionCode;
  pulled?: number;
  pushed?: number;
  deduped?: number;
  /** write runs only — provider nodes rendered into the client's providers slot. */
  defsMaterialized?: number;
  /** write runs only — the client slot was actually rewritten (not merely re-rendered). */
  defsChanged?: boolean;
  /** write runs only — a CHANGED render was followed by a service reload that landed. */
  defsReloaded?: boolean;
  /** write runs only — defs left out of the config because the client defines them itself. */
  defsSkippedBuiltIn?: string[];
  /** read runs only — provider defs imported from the client config (add-only). */
  defsImported?: number;
  /** read runs only — of `defsImported`, nodes migrated from a retired shape. */
  defsConverted?: number;
  /** read runs only — client nodes already owned by the OCR defs file. */
  defsSkipped?: number;
  /** read runs only — client nodes the importer refused (surfaced in `entries`). */
  defsFailed?: number;
  entries: CredentialSyncEntry[];
  detail?: string;
}

/** One client row of the credential-sync table (GET /credential-sync). */
export interface CredentialSyncClientView {
  id: string;
  label: string;
  /** The client is this machine's active flavor: v2 = its db exists; v1 = v1 evidence (auth.json or a v1 version pin) and no v2 evidence. */
  present: boolean;
  /** The write path is usable (service endpoint discoverable / local file merge). */
  writeReady: boolean;
  /**
   * v2 only: the client's materialized `providers` slot differs from the defs
   * book (a push would change it). `undefined` = no defs book / unreadable
   * client config, i.e. nothing to compare.
   */
  defsDrift?: boolean;
  autoRead: boolean;
  autoWrite: boolean;
  lastReadAt?: number;
  lastWriteAt?: number;
  lastRead?: CredentialSyncOutcome;
  lastWrite?: CredentialSyncOutcome;
}

export interface CredentialSyncStatusResponse {
  status: string;
  clients: CredentialSyncClientView[];
}

export interface CredentialSyncRunResponse {
  status: string;
  direction: string;
  read?: CredentialSyncOutcome;
  write?: CredentialSyncOutcome;
}

/** One per-credential purge failure in the honest DELETE reply. */
export interface ProviderPurgeFailure {
  credentialId: string;
  reason: string;
}

/**
 * PurgeAuth=1 detail. The route answers success=false whenever
 * attempted>0 && removed<attempted — partial purges never claim full deletion.
 */
export interface ProviderPurgeResult {
  attempted: number;
  removed: number;
  failed: ProviderPurgeFailure[];
}

/**
 * OcJson failure with the backend's machine-readable `reasonCode` attached
 * when the error body carries one (push 400 preconditions). Purely additive:
 * the message contract is unchanged and message-only callers are unaffected.
 */
/** Controller-backed mihomo calls answer 409 `not-running` while the core is
 * down; keep that code so the console can localize it instead of showing the
 * transport English. */
function mihomoError(body: any, httpStatus: number): OcApiError {
  return new OcApiError(
    body?.message || `HTTP ${httpStatus}`,
    typeof body?.code === 'string' ? body.code : undefined,
    body
  );
}

export class OcApiError extends Error {
  readonly reasonCode?: string;
  /** Parsed non-2xx body — carries the machine params (url/cause/httpStatus)
   * a reasonCode needs for client-side i18n composition. */
  readonly body?: unknown;

  constructor(message: string, reasonCode?: string, body?: unknown) {
    super(message);
    this.name = 'OcApiError';
    this.reasonCode = reasonCode;
    this.body = body;
  }
}

function ocJson<T>(res: Response): Promise<T> {
  if (!res.ok) {
    return res
      .json()
      .catch(() => ({}))
      .then((e: any) => {
        throw new OcApiError(
          e?.error || e?.message || `HTTP ${res.status}`,
          typeof e?.reasonCode === 'string' ? e.reasonCode : undefined,
          e
        );
      }) as Promise<T>;
  }
  return res.json();
}

/** Per-credential write path (rename / disconnect share it). */
function credentialPath(providerId: string, credentialId: string): string {
  return `/api/admin/providers/${encodeURIComponent(providerId)}/credentials/${encodeURIComponent(credentialId)}`;
}

/** Provider-level operator takedown response (disable/enable routes). */
export interface ProviderTakedownResponse {
  status: string;
  success: boolean;
  disabled: boolean;
  provider: string;
  message?: string;
}

export const opencodeApi = {
  async listProviders(): Promise<{
    status: string;
    configPath: string;
    providers: OpenCodeProviderView[];
  }> {
    return ocJson(await fetch(`/api/admin/providers?lang=${encodeURIComponent(api.commentLang())}`));
  },

  /**
   * Take a whole provider out of routing / put it back. State lives in the
   * GLOBAL takedown ledger (not providers.json); the backend resyncs the pool
   * in the same request, so `/v1/models` follows immediately.
   */
  async disableProvider(providerId: string, reason?: string): Promise<ProviderTakedownResponse> {
    return ocJson(
      await fetch(`/api/admin/providers/${encodeURIComponent(providerId)}/disable`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(reason ? { reason } : {}),
      })
    );
  },

  /** Lift the takedown explicitly. Connecting NEW key material lifts it too
   *  (backend, `providerReEnabled`); an idempotent reconnect never does. */
  async enableProvider(providerId: string): Promise<ProviderTakedownResponse> {
    return ocJson(
      await fetch(`/api/admin/providers/${encodeURIComponent(providerId)}/enable`, { method: 'POST' })
    );
  },

  /** One entry of the backend-owned OCR protocol vocabulary (providers/vocabulary.ts). */
  async getProtocolVocabulary(): Promise<ProtocolVocabularyEntry[]> {
    if (protocolVocabularyCache) return protocolVocabularyCache;
    const res = await ocJson<{ status: string; entries: ProtocolVocabularyEntry[] }>(
      await fetch('/api/admin/protocol-vocabulary')
    );
    protocolVocabularyCache = res.entries;
    return res.entries;
  },

  /** Bound credential-store status (kind, capabilities, exclusions, masked credentials). */
  async getCredentialStore(): Promise<CredentialStoreStatusResponse> {
    return ocJson(await fetch('/api/admin/credential-store'));
  },

  /** Credential-sync table: per-client toggles, availability, last outcomes. */
  async getCredentialSync(): Promise<CredentialSyncStatusResponse> {
    return ocJson(await fetch('/api/admin/credential-sync'));
  },

  /** Flip one auto-sync direction of one client. */
  async toggleCredentialSync(
    clientId: string,
    direction: 'read' | 'write',
    enabled: boolean
  ): Promise<{ status: string; client: CredentialSyncClientView }> {
    return ocJson(
      await fetch('/api/admin/credential-sync/toggle', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ clientId, direction, enabled }),
      })
    );
  },

  /** Manual sync run (read / write / both) for one client. */
  async runCredentialSync(
    clientId: string,
    direction: 'read' | 'write' | 'both'
  ): Promise<CredentialSyncRunResponse> {
    return ocJson(
      await fetch('/api/admin/credential-sync/run', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ clientId, direction }),
      })
    );
  },

  /**
   * Pin one credential to the head of its provider's chain by posting the full
   * permutation of credential ids (head = ids[0]). Same wire response shape
   * as the other credential writes.
   */
  async reorderProviderCredentials(providerId: string, ids: string[]): Promise<CredentialWriteResponse> {
    return ocJson(
      await fetch(`/api/admin/providers/${encodeURIComponent(providerId)}/credentials/reorder`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids }),
      })
    );
  },

  /**
   * Set one credential's spread weight (integer 1..CREDENTIAL_WEIGHT_MAX; the
   * backend 400s anything else). OCR-file rows only — a v2-bound store refuses
   * with capability_unsupported. Same wire response shape as the other writes.
   */
  async setProviderCredentialWeight(
    providerId: string,
    credentialId: string,
    weight: number
  ): Promise<CredentialWriteResponse> {
    return ocJson(
      await fetch(credentialPath(providerId, credentialId) + '/weight', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ weight }),
      })
    );
  },

  /**
   * Take one credential out of routing / put it back. The flag lives in OCR's own
   * credential state, so unlike the store writes these work on a read-only binding
   * too. `reason` is an operator note (max 200 chars), display only.
   */
  async disableProviderCredential(
    providerId: string,
    credentialId: string,
    reason?: string
  ): Promise<CredentialWriteResponse> {
    return ocJson(
      await fetch(credentialPath(providerId, credentialId) + '/disable', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(reason ? { reason } : {}),
      })
    );
  },

  /** Lift the takedown (the only path that does — cooldown never will). */
  async enableProviderCredential(providerId: string, credentialId: string): Promise<CredentialWriteResponse> {
    return ocJson(await fetch(credentialPath(providerId, credentialId) + '/enable', { method: 'POST' }));
  },

  /** Set an credential's user-editable label (backend trims, max 80). */
  async renameProviderCredential(
    providerId: string,
    credentialId: string,
    label: string
  ): Promise<CredentialWriteResponse> {
    return ocJson(
      await fetch(credentialPath(providerId, credentialId), {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ label }),
      })
    );
  },

  /**
   * Disconnect one credential: the store holds the
   * only copy of the key, so the caller must have run the double confirmation
   * (see ProvidersPage's Decision 8 arbiter) before calling this.
   */
  async disconnectProviderCredential(
    providerId: string,
    credentialId: string,
    opts: { clientRevoke?: boolean } = {}
  ): Promise<CredentialDisconnectResponse> {
    const qs = opts.clientRevoke === false ? '?clientRevoke=0' : '';
    return ocJson(await fetch(credentialPath(providerId, credentialId) + qs, { method: 'DELETE' }));
  },

  /**
   * Controlled reveal: re-enter the console LOGIN
   * password to export one raw api key. The returned `key` must pass straight
   * from this call's scope into the clipboard — never into component state,
   * the DOM, or any persisted surface.
   */
  async revealProviderKey(
    providerId: string,
    credentialId: string,
    password: string
  ): Promise<{ status: string; key: string }> {
    return ocJson(
      await fetch(credentialPath(providerId, credentialId) + '/reveal', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password }),
      })
    );
  },

  async listPlugins(): Promise<{
    status: string;
    plugins: PluginViewInfo[];
    supportedApi?: Record<string, PluginAxisApiWindow>;
  }> {
    return ocJson(await fetch('/api/admin/plugins'));
  },

  /** Run (or read) the environment preflight for the loaded packages (ADR-0042).
   *  `fresh` bypasses the TTL cache — the console's explicit re-check. The probe
   *  spawns subprocesses, which is why it is a verb of its own and never folded
   *  into `listPlugins()`. */
  async pluginEnvironment(opts: { id?: string; fresh?: boolean } = {}): Promise<{ status: string; environment: PluginEnvironmentMap }> {
    const query = new URLSearchParams();
    if (opts.id) query.set('id', opts.id);
    if (opts.fresh) query.set('fresh', '1');
    const suffix = query.toString() ? `?${query.toString()}` : '';
    return ocJson(await fetch(`/api/admin/plugins/environment${suffix}`));
  },

  /** Dismiss one package's environment advisories for the installed version, or
   *  re-trigger them by passing no codes (ADR-0042). This is the escape hatch: the
   *  verdict is the package's, a package can be wrong, and a soft warning with
   *  no way to silence it is a badge the operator can never clear. */
  async acknowledgePluginEnvironment(id: string, codes: string[]): Promise<{ status: string; acknowledged: string[] }> {
    return ocJson(
      await fetch('/api/admin/plugins/environment/ack', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id, codes }),
      })
    );
  },

  /** URL of an installed plugin's package: packaged zips are returned
   *  verbatim, dev-tree plugins are zipped on the fly by the backend. */
  pluginPackageUrl(id: string): string {
    return `/api/admin/plugins/${encodeURIComponent(id)}/package`;
  },

  /** URL of an installed plugin's brand mark. Empty result for a package that
   *  declares no `logo` asset (or whose file is missing) — 404, and the logo
   *  renderer steps down to its initial-letter chip. */
  pluginLogoUrl(id: string): string {
    return `/api/admin/plugins/${encodeURIComponent(id)}/logo`;
  },

  async uninstallPlugin(id: string, opts: { purgeConfig?: boolean } = {}): Promise<{ status: string; removed: string[]; providersRemoved?: string[]; kept?: string[]; devOnly?: boolean; plugins: PluginViewInfo[] }> {
    const query = opts.purgeConfig ? '?purgeConfig=1' : '';
    const res = await fetch(`/api/admin/plugins/${encodeURIComponent(id)}/uninstall${query}`, { method: 'DELETE' });
    const parsed = (await res.json()) as { status: string; error?: string; removed: string[]; plugins: PluginViewInfo[] };
    if (!res.ok) throw new Error(parsed.error ?? `HTTP ${res.status}`);
    return parsed;
  },

  async setPluginDisabled(id: string, disabled: boolean): Promise<{ status: string; plugins: PluginViewInfo[] }> {
    const res = await fetch(`/api/admin/plugins/${encodeURIComponent(id)}/${disabled ? 'disable' : 'enable'}`, { method: 'POST' });
    const parsed = (await res.json()) as { status: string; error?: string; plugins: PluginViewInfo[] };
    if (!res.ok) throw new Error(parsed.error ?? `HTTP ${res.status}`);
    return parsed;
  },

  async installPlugin(bytes: ArrayBuffer): Promise<{
    status: string;
    id: string;
    plugins: PluginViewInfo[];
    version?: string;
    replacedVersion?: string;
    registered?: string[];
    /** Engine-incompatible package: PARKED (stored, listed, disabled) but
     *  answers nothing until one side is updated — a green toast over this row
     *  is forbidden (ADR-0036 §5). */
    incompatible?: boolean;
    error?: string;
  }> {
    const res = await fetch(`/api/admin/plugins/install`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: bytes,
    });
    const text = await res.text();
    // An empty body (proxy cut, server abort) must not surface as a cryptic
    // "Unexpected end of JSON input" — report the HTTP status instead.
    const parsed = (text ? JSON.parse(text) : {}) as {
      status: string;
      id?: string;
      error?: string;
      plugins: PluginViewInfo[];
      version?: string;
      replacedVersion?: string;
      registered?: string[];
      incompatible?: boolean;
    };
    if (!res.ok || parsed.status !== 'ok') {
      // An engine-INCOMPATIBLE package is PARKED (listed, disabled) and its
      // bytes stay, so the row has to reach the page with the error: a thrown
      // message would leave the operator looking at a list without it.
      if (parsed.plugins?.length) {
        throw Object.assign(new Error(parsed.error ?? `HTTP ${res.status}`), { plugins: parsed.plugins });
      }
      throw new Error(parsed.error ?? `HTTP ${res.status}${text ? '' : ' (empty response)'}`);
    }
    return { ...parsed, id: parsed.id ?? '' };
  },

  async reloadPlugins(): Promise<{ status: string; plugins: PluginViewInfo[]; registered: string[] }> {
    return ocJson(
      await fetch('/api/admin/plugins/reload', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      })
    );
  },

  /** The registry-driven marketplace snapshot (ADR-0037). Cached server-side for
   *  thirty minutes per card; `refresh` re-reads every repository now. */
  async getPluginMarket(opts: { refresh?: boolean; signal?: AbortSignal } = {}): Promise<PluginMarketSnapshot> {
    const query = opts.refresh ? '?refresh=1' : '';
    return ocJson(await fetch(`/api/admin/plugins/market${query}`, opts.signal ? { signal: opts.signal } : undefined));
  },

  /** A market card's cached logo — served from the gateway's disk cache, never
   *  hot-linked from GitHub. */
  pluginMarketLogoUrl(key: string): string {
    return `/api/admin/plugins/market/logo?key=${encodeURIComponent(key)}`;
  },

  /** The configured SOURCES (never a token value). */
  async getPluginMarketSources(): Promise<PluginMarketSources> {
    return ocJson(await fetch('/api/admin/plugins/market/sources'));
  },

  /** The market's own setting: the egress, the sources (masked), and the official
   *  registry pull's state. */
  async getPluginMarketSettings(): Promise<PluginMarketSettings> {
    return ocJson(await fetch('/api/admin/plugins/market/settings'));
  },

  /** Add ONE source. `target` is `owner`, `owner/repo` or `owner/pattern*`;
   *  `label` is REQUIRED — it names the source on every card its scan produces;
   *  `token` is OPTIONAL — an empty one scans public repositories only. */
  async addPluginMarketSource(input: { target: string; label: string; token?: string }): Promise<PluginMarketSources> {
    return ocJson(
      await fetch('/api/admin/plugins/market/sources', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
      })
    );
  },

  /** Edit ONE source in place. `target` is the row's identity (not editable);
   *  `label` is REQUIRED (blank or equal to the scope is refused); `token`
   *  takes `undefined` = keep, `null` = clear, a string = replace. The token
   *  VALUE never reaches the console, so a form can only ever say
   *  keep/replace/clear — never "this is the current one". */
  async updatePluginMarketSource(input: {
    target: string;
    /** Rename the row's SCOPE. Omitted = keep the current scope. */
    nextTarget?: string;
    label: string;
    token?: string | null;
  }): Promise<PluginMarketSources> {
    return ocJson(
      await fetch('/api/admin/plugins/market/sources', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
      })
    );
  },

  async removePluginMarketSource(target: string): Promise<PluginMarketSources> {
    return ocJson(
      await fetch(`/api/admin/plugins/market/sources?target=${encodeURIComponent(target)}`, { method: 'DELETE' })
    );
  },

  /** The market's discovered index (repositories its SOURCES found). */
  async getPluginMarketSourceIndex(): Promise<PluginMarketSourceIndexState> {
    return ocJson(await fetch('/api/admin/plugins/market/source-index'));
  },

  /** Rebuild the index from the configured SOURCES. One listing + one manifest
   *  read per candidate, so this is an explicit verb and never runs on a page
   *  load. */
  async refreshPluginMarketSourceIndex(): Promise<PluginMarketSourceIndexState> {
    return ocJson(
      await fetch('/api/admin/plugins/market/source-index/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      })
    );
  },

  async putPluginMarketSettings(patch: {
    egress?: PluginMarketEgress;
    /** Turn the official registry pull on or off (the URL itself is fixed). */
    registrySync?: boolean;
  }): Promise<PluginMarketSettings> {
    return ocJson(
      await fetch('/api/admin/plugins/market/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      })
    );
  },

  /** Install from the market: the backend downloads the package the repository
   *  publishes (or BUILDS it from source for a `code` row) and lands it through
   *  the SAME pipeline an upload takes. */
  async installPluginFromMarket(repo: string, opts: { ref?: string } = {}): Promise<{
    status: string;
    id: string;
    plugins: PluginViewInfo[];
    version?: string;
    replacedVersion?: string;
    registered?: string[];
    incompatible?: boolean;
    error?: string;
  }> {
    const res = await fetch(`/api/admin/plugins/market/install`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ repo, ...(opts.ref ? { ref: opts.ref } : {}) }),
    });
    return this.installResponse(res);
  },

  /** Shared parser for the market/upgrade verbs, which answer the same body an
   *  upload does — including a PARKED package riding its rows on the error. */
  async installResponse(res: Response): Promise<{
    status: string;
    id: string;
    plugins: PluginViewInfo[];
    version?: string;
    replacedVersion?: string;
    registered?: string[];
    incompatible?: boolean;
    error?: string;
  }> {
    const text = await res.text();
    const parsed = (text ? JSON.parse(text) : {}) as {
      status: string;
      id?: string;
      error?: string;
      plugins?: PluginViewInfo[];
      version?: string;
      replacedVersion?: string;
      registered?: string[];
      incompatible?: boolean;
    };
    if (!res.ok || parsed.status !== 'ok') {
      // A parked (engine-incompatible) package rides the error with its rows so
      // the page does not lose the row it just created. Only a body that
      // CARRIES rows is re-thrown with them attached.
      if (parsed.plugins?.length) {
        throw Object.assign(new Error(parsed.error ?? `HTTP ${res.status}`), { plugins: parsed.plugins });
      }
      throw new Error(parsed.error ?? `HTTP ${res.status}${text ? '' : ' (empty response)'}`);
    }
    return { ...parsed, id: parsed.id ?? '', plugins: parsed.plugins ?? [] };
  },

  /** The version monitor: every installed plugin a registry entry describes,
   *  compared against that repository's current manifest version. */
  async getPluginUpdates(opts: { refresh?: boolean; signal?: AbortSignal } = {}): Promise<PluginUpdateSnapshot> {
    return ocJson(
      await fetch(
        `/api/admin/plugins/updates${opts.refresh ? '?refresh=1' : ''}`,
        opts.signal ? { signal: opts.signal } : undefined
      )
    );
  },

  /** Upgrade ONE installed plugin from the repository it came from. `ref` pins a
   *  `code` rebuild (and makes a downgrade an explicit choice). */
  async upgradePlugin(id: string, opts: { ref?: string } = {}): Promise<{
    status: string;
    id: string;
    plugins: PluginViewInfo[];
    version?: string;
    replacedVersion?: string;
    incompatible?: boolean;
    error?: string;
  }> {
    const query = opts.ref ? `?ref=${encodeURIComponent(opts.ref)}` : '';
    const res = await fetch(`/api/admin/plugins/${encodeURIComponent(id)}/upgrade${query}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    return this.installResponse(res);
  },

  /** Upgrade every plugin whose registry row is newer. Sequential server-side:
   *  one failure leaves the packages before it upgraded and names the failure. */
  async upgradeAllPlugins(): Promise<{ status: string; results: PluginUpgradeResult[]; plugins: PluginViewInfo[] }> {
    return ocJson(
      await fetch('/api/admin/plugins/upgrades/run', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      })
    );
  },

  /** Schema + current values (defaults already merged) for a plugin's settings drawer. */
  async getPluginConfig(id: string): Promise<{
    status: string;
    schema: PluginConfigFieldInfo[];
    sections?: PluginConfigSectionInfo[];
    values: Record<string, unknown>;
    clientModels?: ClientModelOption[];
  }> {
    const res = await fetch(`/api/admin/plugins/${encodeURIComponent(id)}/config`);
    const parsed = (await res.json()) as {
      status: string;
      error?: string;
      schema: PluginConfigFieldInfo[];
      sections?: PluginConfigSectionInfo[];
      values: Record<string, unknown>;
      clientModels?: ClientModelOption[];
    };
    if (!res.ok) throw new Error(parsed.error ?? `HTTP ${res.status}`);
    return parsed;
  },

  /** Job-level activity rows (newest first; day JSONL on disk). id null = every plugin's ledger, merged. */
  async getPluginActivity(
    id: string | null,
    opts: { limit?: number; offset?: number; from?: string; to?: string } = {}
  ): Promise<{
    status: string;
    retentionDays: number;
    hasMore: boolean;
    events: Array<{
      pluginId: string;
      ts: string;
      kind: string;
      level: 'info' | 'warn' | 'error';
      message: string;
      detail?: Record<string, unknown>;
    }>;
  }> {
    const params = new URLSearchParams();
    if (opts.limit !== undefined) params.set('limit', String(opts.limit));
    if (opts.offset !== undefined) params.set('offset', String(opts.offset));
    if (opts.from) params.set('from', opts.from);
    if (opts.to) params.set('to', opts.to);
    const qs = params.size > 0 ? `?${params.toString()}` : '';
    const url =
      id === null
        ? `/api/admin/plugins/activity${qs}`
        : `/api/admin/plugins/${encodeURIComponent(id)}/activity${qs}`;
    const res = await fetch(url);
    const parsed = (await res.json()) as {
      status: string;
      error?: string;
      retentionDays: number;
      hasMore?: boolean;
      events: Array<{
        pluginId: string;
        ts: string;
        kind: string;
        level: 'info' | 'warn' | 'error';
        message: string;
        detail?: Record<string, unknown>;
      }>;
    };
    if (!res.ok) throw new Error(parsed.error ?? `HTTP ${res.status}`);
    return { ...parsed, hasMore: parsed.hasMore ?? false };
  },

  /** Operator clear: id null = every plugin's ledger; from/to narrow to a day range. Ids that actually went. */
  async clearPluginActivity(id: string | null, opts: { from?: string; to?: string } = {}): Promise<{ status: string; cleared: string[] }> {
    const url =
      id === null
        ? '/api/admin/plugins/activity/clear'
        : `/api/admin/plugins/${encodeURIComponent(id)}/activity/clear`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: opts.from || undefined, to: opts.to || undefined }),
    });
    const parsed = (await res.json()) as { status: string; error?: string; cleared?: string[] };
    if (!res.ok) throw new Error(parsed.error ?? `HTTP ${res.status}`);
    return { status: parsed.status, cleared: parsed.cleared ?? [] };
  },

  /** Persist the FULL values object; the backend validates and reports warnings. */
  async putPluginConfig(
    id: string,
    values: Record<string, unknown>
  ): Promise<{
    status: string;
    values: Record<string, unknown>;
    warnings: string[];
    /** Client model surfaces re-materialized from this save (gateway plugins own
     *  one; e.g. Junie's profile files). Empty when the plugin owns none. */
    surfaces?: Array<{ client: string; ok: boolean; message: string }>;
    clientModels?: ClientModelOption[];
  }> {
    const res = await fetch(`/api/admin/plugins/${encodeURIComponent(id)}/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ values }),
    });
    const parsed = (await res.json()) as {
      status: string;
      error?: string;
      values?: Record<string, unknown>;
      warnings?: string[];
      surfaces?: Array<{ client: string; ok: boolean; message: string }>;
      clientModels?: ClientModelOption[];
    };
    if (!res.ok) throw new Error(parsed.error ?? `HTTP ${res.status}`);
    return {
      status: parsed.status,
      values: parsed.values ?? values,
      warnings: parsed.warnings ?? [],
      surfaces: parsed.surfaces,
      clientModels: parsed.clientModels,
    };
  },

  async catalog(refresh = false): Promise<{ status: string; source: string; providers: OpenCodeCatalogProvider[] }> {
    // Plugin preset name lookup uses the UI Lang short code — the backend maps
    // it to the manifest's BCP-47 locale keys (host.ts LANG_TO_BCP47 mirror).
    const lang = (typeof localStorage !== 'undefined' && localStorage.getItem('ocr_lang')) || 'zh';
    return ocJson(await fetch(`/api/admin/catalog/providers?lang=${encodeURIComponent(lang)}${refresh ? '&refresh=1' : ''}`));
  },

  async catalogSources(): Promise<{
    status: string;
    syncIntervalMs: number;
    /** epoch ms of the next scheduled pass (retry window after a degraded pass); 0 = not started */
    nextSyncAt: number;
    sources: CatalogSourceView[];
  }> {
    return ocJson(await fetch('/api/admin/catalog/sources'));
  },

  async setCatalogSyncInterval(intervalMs: number): Promise<{ status: string; syncIntervalMs: number }> {
    return ocJson(
      await fetch('/api/admin/catalog/sync-interval', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ intervalMs }),
      })
    );
  },

  async catalogSourceData(id: string): Promise<CatalogSourceDataResponse> {
    return ocJson(await fetch(`/api/admin/catalog/sources/${encodeURIComponent(id)}/data`));
  },

  async addCatalogSource(payload: {
    id: string;
    type: string;
    url: string;
    priority?: number;
    enabled?: boolean;
    map?: Record<string, any>;
  }): Promise<{ status: string; source: CatalogSourceView }> {
    return ocJson(
      await fetch('/api/admin/catalog/sources', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      })
    );
  },

  async toggleCatalogSource(id: string, enabled: boolean): Promise<{ status: string; source: CatalogSourceView }> {
    return ocJson(
      await fetch(`/api/admin/catalog/sources/${encodeURIComponent(id)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled }),
      })
    );
  },

  async removeCatalogSource(id: string): Promise<{ status: string }> {
    return ocJson(await fetch(`/api/admin/catalog/sources/${encodeURIComponent(id)}`, { method: 'DELETE' }));
  },

  async refreshCatalogSource(id: string): Promise<{ status: string; source: CatalogSourceView }> {
    return ocJson(await fetch(`/api/admin/catalog/sources/${encodeURIComponent(id)}/refresh`, { method: 'POST' }));
  },

  async refreshAllCatalogSources(): Promise<{ status: string; sources: CatalogSourceView[] }> {
    return ocJson(await fetch('/api/admin/catalog/sources/refresh', { method: 'POST' }));
  },

  async lockedCatalogModels(): Promise<{ status: string; lockedModels: string[] }> {
    return ocJson(await fetch('/api/admin/catalog/locked-models'));
  },

  async ocrCatalog(): Promise<{ status: string; providers: OcrCatalogProvider[] }> {
    return ocJson(await fetch('/api/admin/catalog/ocr'));
  },

  async getCatalogOverride(providerId: string, modelId: string): Promise<{ status: string; entry: Record<string, any> | null }> {
    const qs = new URLSearchParams({ providerId, modelId });
    return ocJson(await fetch(`/api/admin/catalog/override?${qs.toString()}`));
  },

  async putCatalogOverride(
    providerId: string,
    modelId: string,
    entry: Record<string, any>
  ): Promise<{ status: string }> {
    return ocJson(
      await fetch('/api/admin/catalog/override', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ providerId, modelId, entry }),
      })
    );
  },

  async removeCatalogOverride(providerId: string, modelId: string): Promise<{ status: string }> {
    const qs = new URLSearchParams({ providerId, modelId });
    return ocJson(await fetch(`/api/admin/catalog/override?${qs.toString()}`, { method: 'DELETE' }));
  },

  async toggleCatalogModelLock(id: string, locked: boolean): Promise<{ status: string; lockedModels: string[] }> {
    return ocJson(
      await fetch('/api/admin/catalog/locked-models', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id, locked }),
      })
    );
  },

  async listModels(params?: { provider?: string; connected?: boolean; maintained?: boolean; type?: string }): Promise<{
    status: string;
    source: string;
    total: number;
    models: OpenCodeModelView[];
    priceLabels?: PriceLabel[];
  }> {
    const qs = new URLSearchParams();
    if (params?.provider) qs.set('provider', params.provider);
    if (params?.connected) qs.set('connected', '1');
    if (params?.maintained) qs.set('maintained', '1');
    if (params?.type) qs.set('type', params.type);
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return ocJson(await fetch(`/api/admin/models${suffix}`));
  },

  async createProvider(payload: ProviderDefPayload): Promise<{ status: string; success: boolean }> {
    return ocJson(
      await fetch('/api/admin/providers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      })
    );
  },

  async updateProvider(id: string, payload: Partial<ProviderDefPayload>): Promise<{ status: string; success: boolean }> {
    return ocJson(
      await fetch(`/api/admin/providers/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      })
    );
  },

  /** The serving path of `id`'s uploaded logo — the ONE spelling of
   *  the URL on this side (backend provider-logos.ts owns the truth).
   *  The backend appends `?v=<mtime>-<size>` (a replace stores
   *  different bytes under the same path; an unchanged src string is
   *  never re-fetched), so recognition of an upload path is a PREFIX
   *  match through `isProviderLogoPath`, never string equality. */
  providerLogoUrl(id: string): string {
    return `/api/admin/providers/${encodeURIComponent(id)}/logo`;
  },

  /** True when `v` is (a versioned form of) `id`'s upload URL. */
  isProviderLogoPath(v: string | undefined, id: string): boolean {
    return !!v && v.startsWith(this.providerLogoUrl(id));
  },

  /** Replace `id`'s uploaded logo: raw image bytes, format sniffed
   *  server-side (the browser's guessed MIME never decides what is
   *  stored). */
  async uploadProviderLogo(id: string, blob: Blob): Promise<{ status: string; success: boolean; logo?: string }> {
    return ocJson(
      await fetch(this.providerLogoUrl(id), {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: blob,
      })
    );
  },

  async deleteProviderLogo(id: string): Promise<{ status: string; success: boolean }> {
    return ocJson(await fetch(this.providerLogoUrl(id), { method: 'DELETE' }));
  },

  /**
   * Connect hands a key to the BOUND store. `deduped:true` = the store already
   * held this exact key for the provider, so NO second credential was created
   * (idempotent success — `credential` names the row that survived).
   * `headPreserved` = the sink auto-activated the new key and this surface handed
   * the default credential back to the credential that was serving (opencode's `active`
   * is ALSO the key its own CLI uses, so adding an credential must not repoint it).
   * The reply mirrors backend console.ts `connect` inline.
   */
  /** Enable a preset whose plugin owns login. No credential is written.
   *
   *  This door has no fallback credential, so a lane that cannot read its models is
   *  NOT connected: the backend answers 409 `local_login_unavailable` and this call
   *  rejects, letting the caller show a refusal instead of a false "connected". */
  async connectLocal(id: string): Promise<{
    status: string;
    success: boolean;
    connected: boolean;
    /** Defs node created by this call. */
    nodeCreated?: boolean;
    /** Models written by the connect-time auto-fill. */
    modelsFilled?: number;
    /** A non-credential pull failure — the connection still stands. */
    fillWarning?: string;
  }> {
    return ocJson(
      await fetch(`/api/admin/providers/${encodeURIComponent(id)}/connect-local`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      })
    );
  },

  /** Is the plugin's own login usable here? Cheap stat, asked before the door. */
  async localLoginStatus(id: string): Promise<{ supported: boolean; available?: boolean; command?: string }> {
    return ocJson(
      await fetch(`/api/admin/providers/${encodeURIComponent(id)}/local-login`, {
        headers: { Accept: 'application/json' },
      })
    );
  },

  async connectProvider(
    id: string,
    apiKey: string,
    baseURL?: string
  ): Promise<{
    status: string;
    success: boolean;
    deduped?: boolean;
    credential?: CredentialMeta;
    headPreserved?: CredentialMeta;
    /** A NEW credential lifted the provider's operator takedown (a deduped
     *  reconnect never does): its models are back in routing. */
    providerReEnabled?: boolean;
    /** Defs node created by this call. */
    nodeCreated?: boolean;
    /** Models written by the connect-time auto-fill. */
    modelsFilled?: number;
    /** Why the auto-fill could not run — the connection still stands. */
    fillError?: string;
    message?: string;
  }> {
    return ocJson(
      await fetch(`/api/admin/providers/${encodeURIComponent(id)}/connect`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ apiKey, baseURL }),
      })
    );
  },

  /** Begin a plugin web-login session; returns the vendor authorize URL for
   *  the browser (device flow — plugin-owned protocol). */
  async webLoginStart(providerId: string): Promise<{ authUrl: string }> {
    const res = await fetch(`/api/admin/providers/${encodeURIComponent(providerId)}/web-login/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    const json = (await res.json().catch(() => ({}))) as { authUrl?: string; error?: string };
    if (!res.ok || !json.authUrl) throw new Error(json.error ?? `web-login start failed (${res.status})`);
    return { authUrl: json.authUrl };
  },

  /** Poll the in-flight web-login once. done = finished; the backend has
   *  already wired the token into the credential store and pulled the model book. */
  async webLoginPoll(providerId: string): Promise<{
    done: boolean;
    connected?: boolean;
    error?: string;
    modelsFilled?: number;
    fillError?: string;
    /** The fresh login token lifted the provider's operator takedown. */
    providerReEnabled?: boolean;
  }> {
    const res = await fetch(`/api/admin/providers/${encodeURIComponent(providerId)}/web-login/poll`, {
      headers: { Accept: 'application/json' },
    });
    const json = (await res.json().catch(() => ({}))) as {
      done?: boolean;
      connected?: boolean;
      error?: string;
      modelsFilled?: number;
      fillError?: string;
      providerReEnabled?: boolean;
    };
    if (!res.ok) throw new Error(json.error ?? `web-login poll failed (${res.status})`);
    return {
      done: Boolean(json.done),
      connected: json.connected,
      error: json.error,
      modelsFilled: json.modelsFilled,
      fillError: json.fillError,
      providerReEnabled: json.providerReEnabled,
    };
  },

  /** Manually complete a web login: the operator pastes a token/code obtained
   *  off-box. connected=false carries the plugin's rejection reason. */
  async webLoginSubmit(providerId: string, code: string): Promise<{
    connected: boolean;
    error?: string;
    modelsFilled?: number;
    fillError?: string;
    /** The fresh login token lifted the provider's operator takedown. */
    providerReEnabled?: boolean;
  }> {
    const res = await fetch(`/api/admin/providers/${encodeURIComponent(providerId)}/web-login/submit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code }),
    });
    const json = (await res.json().catch(() => ({}))) as {
      connected?: boolean;
      error?: string;
      modelsFilled?: number;
      fillError?: string;
      providerReEnabled?: boolean;
    };
    if (!res.ok) throw new Error(json.error ?? `web-login submit failed (${res.status})`);
    return {
      connected: Boolean(json.connected),
      error: json.error,
      modelsFilled: json.modelsFilled,
      fillError: json.fillError,
      providerReEnabled: json.providerReEnabled,
    };
  },
  /**
   * Ask which outbound wires an UNSAVED baseURL answers a model list on, for the
   * create-form hint. The route writes nothing and never reads the credential store,
   * so an inline key only travels to the URL typed beside it. `signal` cancels a probe
   * the operator has already typed past.
   */
  async detectProviderProtocols(
    payload: { baseURL: string; apiKey?: string; headers?: Record<string, string>; providerId?: string },
    signal?: AbortSignal
  ): Promise<{ status: string; success: boolean; protocols: ProtocolPresenceMap }> {
    return ocJson(
      await fetch('/api/admin/protocol-detect', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal,
      })
    );
  },

  /**
   * Protocol detection for a SAVED provider — the def edit dialog's manual trigger.
   * The route pairs the def's own baseURL with the credential already bound to the
   * provider, so neither a URL nor a key travels from here (a body baseURL is refused:
   * a stored key must never be aimed at a destination the caller names). `signal`
   * cancels a probe whose dialog has already been dismissed.
   */
  async detectProviderProtocolsFor(
    id: string,
    signal?: AbortSignal
  ): Promise<{ status: string; success: boolean; protocols: ProtocolPresenceMap }> {
    return ocJson(
      await fetch(`/api/admin/providers/${encodeURIComponent(id)}/protocol-detect`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
        signal,
      })
    );
  },

  async testProvider(
    id: string,
    payload?: { modelId?: string; apiKey?: string; baseURL?: string; credentialId?: string; protocol?: string }
  ): Promise<TestProviderResult> {
    return ocJson(
      await fetch(`/api/admin/providers/${encodeURIComponent(id)}/test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload ?? {}),
      })
    );
  },

  /**
   * PurgeAuth=1 deletes the config node AND loops per-credential disconnects
   * through the bound store; the reply carries the honest `purge` detail.
   */
  async deleteProvider(
    id: string,
    purgeAuth = false
  ): Promise<{ status: string; success: boolean; message?: string; purge?: ProviderPurgeResult; defRemoved?: boolean }> {
    return ocJson(
      await fetch(`/api/admin/providers/${encodeURIComponent(id)}${purgeAuth ? '?purgeAuth=1' : ''}`, {
        method: 'DELETE',
      })
    );
  },

  // -- Per-provider model maintenance (config-defined providers only) ----

  async listProviderModels(id: string): Promise<{ status: string; id: string; models: Record<string, any> }> {
    return ocJson(await fetch(`/api/admin/providers/${encodeURIComponent(id)}/models`));
  },

  async addProviderModel(
    id: string,
    model: {
      id: string;
      name?: string;
      modelID?: string;
      disabled?: boolean;
      capabilities?: { tools?: boolean; input?: string[]; output?: string[] };
      settings?: Record<string, any>;
      headersText?: string;
      bodyText?: string;
      compatibility?: { reasoningField?: string };
      variants?: { id: string; settings?: Record<string, any> }[];
      reasoning?: boolean;
      toolCall?: boolean;
      attachment?: boolean;
      temperature?: boolean;
      modalities?: { input?: string[]; output?: string[] };
      contextLimit?: number;
      outputLimit?: number;
      cost?: Record<string, number>;
      definition?: Record<string, any>;
    }
  ): Promise<{ status: string; success: boolean; model: string }> {
    return ocJson(
      await fetch(`/api/admin/providers/${encodeURIComponent(id)}/models`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(model),
      })
    );
  },

  async updateProviderModel(
    id: string,
    modelId: string,
    patch: {
      name?: string;
      modelID?: string;
      disabled?: boolean;
      capabilities?: { tools?: boolean; input?: string[]; output?: string[] };
      settings?: Record<string, any>;
      headersText?: string;
      bodyText?: string;
      compatibility?: { reasoningField?: string };
      variants?: { id: string; settings?: Record<string, any> }[];
      reasoning?: boolean;
      toolCall?: boolean;
      attachment?: boolean;
      temperature?: boolean;
      modalities?: { input?: string[]; output?: string[] };
      contextLimit?: number;
      outputLimit?: number;
      newId?: string;
      cost?: Record<string, number>;
      definition?: Record<string, any>;
    }
  ): Promise<{ status: string; success: boolean; model: string }> {
    return ocJson(
      await fetch(`/api/admin/providers/${encodeURIComponent(id)}/models/${encodeURIComponent(modelId)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      })
    );
  },

  async deleteProviderModel(id: string, modelId: string): Promise<{ status: string; success: boolean }> {
    return ocJson(
      await fetch(`/api/admin/providers/${encodeURIComponent(id)}/models/${encodeURIComponent(modelId)}`, {
        method: 'DELETE',
      })
    );
  },

  /** Config references to one maintained model — the delete confirmation's
   *  warning list (advisory; the delete route never blocks on it). */
  async modelReferences(id: string, modelId: string): Promise<{ status: string; model: string; references: ModelReference[] }> {
    return ocJson(
      await fetch(`/api/admin/providers/${encodeURIComponent(id)}/models/${encodeURIComponent(modelId)}/references`)
    );
  },

  /** Persist the provider's model order. The defs file is the order truth, so
   *  this is a real write (the client defs push follows). */
  async reorderProviderModels(
    id: string,
    ids: string[]
  ): Promise<{ status: string; success: boolean; order: string[]; changed: boolean }> {
    return ocJson(
      await fetch(`/api/admin/providers/${encodeURIComponent(id)}/models/reorder`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids }),
      })
    );
  },

  async pullProviderModels(
    id: string,
    opts: { pattern?: string; ids?: string[]; dryRun?: boolean; live?: boolean } = {}
  ): Promise<{
    status: string;
    live?: boolean;
    matched?: number;
    pullable?: number;
    pulled?: number;
    skipped?: number;
    success?: boolean;
    hint?: string;
    /** Already-defined models whose stale `disabled` flag was cleared. */
    cleared?: number;
    models: OpenCodeModelView[] | string[];
  }> {
    // Failure bodies (pull_* reasonCodes + machine params) arrive on the
    // thrown OcApiError.body — localized by apiErrorText() in useModelTest.
    return ocJson(
      await fetch(`/api/admin/providers/${encodeURIComponent(id)}/models/pull`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(opts),
      })
    );
  },

  async clearProviderModels(id: string, pattern?: string): Promise<{ status: string; success: boolean; removed?: number }> {
    return ocJson(
      await fetch(`/api/admin/providers/${encodeURIComponent(id)}/models/clear`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pattern }),
      })
    );
  },

};
