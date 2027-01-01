import { LLMProvider, type UpstreamEventContext, type CallCredential } from './base.js';
import { pickDialWire } from './dial-wire.js';
import { createHash } from 'node:crypto';
import { isCompactionTrigger } from '../session/resp-store.js';
import { compactCrossProtocolContext, crossProtocolContextBudget, estimateInputTokens, usesGatewayContextBudget } from '../compression/cross-protocol.js';
import { OpenAIChatProvider } from './executors/openai-chat.js';
import { AnthropicMessagesProvider } from './executors/anthropic-messages.js';
import { OpenAIResponsesProvider } from './executors/openai-responses.js';
import { GoogleGeminiProvider } from './executors/google-gemini.js';
import { getModelServicePlugin } from '../plugins/host.js';
import { ModelRegistration, ModelVariant, ProviderConfig, RouterConfig, TiersConfig, TierMemberRule, ComboConfig, ComboModelRef } from '../config/types.js';
import { PoolMembership, ReasoningEffort, TierLevel, TIER_RANK, COST_MODE_TIER_CEILING, EFFORT_LADDER, matchEffortToSupport, modelSupportsEfforts, type EffortMap } from '../types/router.js';
import type { CanonicalRequest, CanonicalResponse, OutputItem } from '../ir/types.js';
import { IrUnsupportedError } from '../ir/errors.js';
import { withDialContext } from '../ir/validate.js';
import { clampMaxOutputTokens } from '../ir/generation-limit.js';
import { uniquifyToolCallIds } from '../pipeline/tool-pairing.js';
import { createEventAccumulator } from '../ir/stream.js';
import { createToolMarkupScanner, detectToolMarkupLeak, type ToolMarkupLeak } from './compat/tool-markup-leak.js';
import { createToolMarkupStreamRecovery, recoverToolMarkupInResponse, toolMarkupRecoveryFor } from './compat/tool-markup-recovery.js';
import { recordFailureEvent } from '../observability/failure-events.js';
import type { StreamRelay } from '../utils/stream-relay.js';
import { createPluginProvider } from './executors/plugin-adapter.js';
import { isPluginWire } from './plugin-wires.js';
import { canonicalProtocol } from './protocol.js';
import { CircuitBreakerManager, ClientAbortedError, UpstreamError, type ModelAvailability, type ModelHealthView } from '../resilience/index.js';
import { selectCredential } from '../pipeline/credential-selection.js';
import { globMatchAny } from '../utils/glob.js';
import { loadConfig } from '../config/index.js';
import { DEFAULT_ROUTING_EFFORT_FALLBACK, PROMPT_BYTES_PER_TOKEN } from '../config/defaults.js';
import {
  evaluateModelCapability,
  filterCapableModels,
  type RequestCapabilities,
} from '../router/capability-match.js';
import { isModelAllowedInTiers } from '../auth/model-access.js';
import { credentialModelSubject, credentialSubject, getRateLimiter } from '../ratelimit/rate-limiter.js';
import type { ModelAccessConfig } from '../config/types.js';
import { resolveEgress, type EgressDirectReason } from '../utils/proxy.js';
import { resolveTierMembers, claimModel, claimInTier, matchingTiers, applyEffortMap, markExactFullIds, MEMBER_TIER_ORDER, TIER_DESCENDING_ORDER, comboMemberRefsOf, expandComboRefs, RESERVED_IDS, type ComboRefHit, type ExpandedMembers } from './member-match.js';
import {
  hasAnyAutoTier,
  isAutoTier,
  overlayMembershipRules,
  withResolvedMembershipMode,
} from './tier-membership-mode.js';
import {
  autoMembersToRules,
  catalogFactsFromRecords,
  computeAutoTierMembership,
  lookupCatalogFacts,
  type AutoCatalogFacts,
  type AutoTierDecision,
} from './tier-auto-policy.js';
import type { CatalogProviderRecord } from '../opencode/catalog/types.js';
import { WeightedRoundRobin, normalizeSelectionStrategy, normalizeMemberWeight, type SelectionStrategy } from './selection.js';
import { buildWithheldModelView, EMPTY_WITHHELD_MODEL_VIEW, type WithheldModel, type WithheldModelView } from './withheld-models.js';
import { comparePriceBucket, comparePriceThenId, samePriceBucket } from './price-order.js';

/**
 * Normalize a client-supplied upstream host for provider matching: lowercase,
 * strip IPv6 brackets and a trailing :port. Returns undefined for empty or
 * non-string input so callers can treat "no host" uniformly.
 */
function normalizeHostHeader(host: unknown): string | undefined {
  if (typeof host !== 'string') return undefined;
  let h = host.trim().toLowerCase();
  if (!h) return undefined;
  if (h.startsWith('[')) {
    const end = h.indexOf(']');
    if (end > 0) h = h.slice(1, end);
  } else if (h.includes(':')) {
    h = h.split(':')[0];
  }
  return h || undefined;
}

/** Hostname of a provider baseUrl, or undefined when it is absent/malformed
 *  (WHATWG URL already lowercases the hostname). */
function hostOfBaseUrl(baseUrl: unknown): string | undefined {
  if (typeof baseUrl !== 'string' || !baseUrl.trim()) return undefined;
  try {
    return new URL(baseUrl).hostname || undefined;
  } catch {
    return undefined;
  }
}

/**
 * One line at the observation join point. Residual markup is an UPSTREAM defect
 * the operator has to act on (wrong endpoint, or a relay whose tool-call parser
 * is off), so it belongs in the failure ledger. Validated recovered calls have
 * their own response marker; this row fires only for markup left unrecovered.
 */
function reportToolMarkupLeak(leak: ToolMarkupLeak | null, model: ModelRegistration): void {
  if (!leak) return;
  recordFailureEvent({
    model: model.id,
    provider: model.provider,
    errorClass: 'UNKNOWN',
    role: 'serving',
    message:
      `upstream returned ${leak.calls} tool-call block(s) as TEXT — the endpoint is not ` +
      'converting its own tool-call format; point the provider at an API that parses it',
  });
}

/**
 * Outbound egress of ONE dial attempt (ADR-0018 vocabulary): straight out of
 * the machine, or through the operator's outbound proxy (ADR-0022), whose
 * redacted endpoint rides along. Absent = unknown — never read as direct.
 *
 * `direct` carries WHY (`reason`, the `EgressDirectReason`), so a later reader
 * can tell a genuine direct dial apart from a `no-endpoint` REFUSAL: a dial that
 * was demanded to use the proxy and had none to dial. `proxiedFetch` throws
 * `OutboundEgressRefusedError` for `no-endpoint` and nothing was dialed, so the
 * only legal stamp for it is `undefined` (UNKNOWN), never `direct` — exactly the
 * rule `egressFor` enforces below, matching the connectivity probe.
 */
export type AttemptEgress =
  | { mode: 'direct'; reason: EgressDirectReason }
  | { mode: 'proxy'; origin: string };

export class ProviderRegistry {
  private providers = new Map<string, LLMProvider>();
  private models = new Map<string, ModelRegistration>();
  private tierDefaults = new Map<TierLevel, ModelRegistration>();
  private circuitBreakerManager: CircuitBreakerManager;
  private tierPolicies: TiersConfig;
  /**
   * The COMMITTED member-list view pools read: `tiers.<t>.members` with
   * `combo:<id>` refs expanded, stored by reclassifyTiers (the one commit
   * point) and initialized from the boot config. Every pool read — candidates,
   * weights, effort translation, membership sets — goes through this snapshot,
   * so what routing sees is always exactly what was last committed.
   */
  private committedMembers: Record<TierLevel, TierMemberRule[]> = { lite: [], plus: [], pro: [], ultra: [] };
  /** Catalog facts used by auto membership (window / tools / status / reasoning). */
  private catalogFacts = new Map<string, AutoCatalogFacts>();
  /** Monotonic revision bumped on every catalog-facts replacement; gateway
   *  catalog projections include it so a catalog-only metadata change cannot
   *  leave their snapshot stale. */
  private catalogFactsRevision = 0;
  /** Last auto-policy projection, including per-model reasons for the console. */
  private lastAutoDecision: AutoTierDecision | null = null;
  /** Fingerprint of the last committed membership view — skip no-op recommits. */
  private membersFingerprint = '';
  /** Smooth weighted round-robin cursors — one per tier pool. */
  private tierRr = new WeightedRoundRobin();
  private combos = new Map<string, ComboConfig>();
  /** Smooth weighted round-robin cursors — one per combo pool. */
  private comboRr = new WeightedRoundRobin();
  /** Fingerprint of the combo section last applied by applyCombos — lets the
   *  lazy hand-edit safety net skip no-op replays instead of resetting
   *  round-robin cursors and re-logging skip warnings every TTL window. */
  private combosFingerprint = '';
  /** Raw configs for every configured provider (all types) — lets the
   *  /v1/systemone route reach provider baseUrl/apiKey (this map is the
   *  credential/config source for chat providers registered outside the
   *  constructor). */
  private providerConfigs = new Map<string, ProviderConfig>();
  /** Pre-resolved baseUrl hostname per provider (constructor-time; the
   *  configs themselves are constructor-populated and never mutate) — keeps
   *  bare-name host disambiguation off the URL parser in the hot path. */
  private providerHosts = new Map<string, string | undefined>();
  /** Sibling-id index for model variants: `<baseId>-<variantId>` → base + variant. */
  private variantIndex = new Map<string, { baseId: string; variant: ModelVariant }>();
  /**
   * Per-provider credential chains for per-call selection,
   * populated ONLY through `registerProvider` (the boot path hands raw keys from
   * `buildDirectPool` here and nowhere else). NEVER serialize: masked credential
   * views keep going through the credential store's `CredentialMeta`. Chain order =
   * selection priority (active head first); default credential = the boot-baked
   * `config.apiKey` (inline-precedence case included — boot prepends it).
   */
  private credentialChains = new Map<string, CallCredential[]>();
  private mockMode = false;
  /**
   * Ids the pool builder deliberately kept out of `models` (a provider takedown,
   * a model the operator disabled, a provider with no credential, a definition
   * that cannot be routed). Installed with every pool apply, so a client that
   * keeps naming one is refused instead of silently falling through the
   * addressing ladder to `auto`. See providers/withheld-models.ts.
   */
  private withheldModels: WithheldModelView = EMPTY_WITHHELD_MODEL_VIEW;
  private autoRefreshMembers = true;
  private lastMembersRefreshAt = 0;
  /** Live config object (the hot-reload target): read per call so a
   *  `routing.effortFallback` save takes effect without a restart. */
  private config: RouterConfig;

  constructor(config: RouterConfig, mockMode = false, providerConfigs: ProviderConfig[] = []) {
    this.mockMode = mockMode;
    this.config = config;
    this.tierPolicies = withResolvedMembershipMode(config.tiers || {});
    // The breaker rules resolver borrows trip.rateLimit.hardTripAboveMs's
    // default from retry.inplace.maxRateLimitWaitMs (spec: the breaker-side
    // copy never rewrites the retry-side in-place-retry decision).
    this.circuitBreakerManager = new CircuitBreakerManager(config.circuitBreaker, Date.now, undefined, config.retry);

    // Chat providers materialize exclusively from the provider-defs file +
    // CredentialStore (ADR-0005/0010) and enter via `registerProvider`; tests
    // may hand extra configs through the third constructor parameter.
    for (const pConfig of providerConfigs) {
      const wire = canonicalProtocol(pConfig.type);
      this.providerConfigs.set(pConfig.name, pConfig);
      this.providerHosts.set(pConfig.name, hostOfBaseUrl(pConfig.baseUrl));
      if (wire === 'anthropic-messages') {
        this.providers.set(pConfig.name, new AnthropicMessagesProvider(pConfig));
      } else if (wire === 'openai-responses') {
        this.providers.set(pConfig.name, new OpenAIResponsesProvider(pConfig));
      } else if (wire === 'google-gemini') {
        this.providers.set(pConfig.name, new GoogleGeminiProvider(pConfig));
      } else if (wire === 'openai-chat') {
        this.providers.set(pConfig.name, new OpenAIChatProvider(pConfig));
      } else if (wire === 'systemone') {
        // Decision-wire providers have NO chat executor (ADR-0008 §7) — the
        // native decision path calls them through protocols/systemone/native.ts.
        // Register a placeholder that fails any chat dispatch honestly.
        this.providers.set(pConfig.name, {
          name: pConfig.name,
          createCompletion: async () => {
            throw new Error(
              `Provider '${pConfig.name}' is on the System One decision wire — it serves /v1/systemone natively and cannot answer chat completions`
            );
          },
        });
      } else {
        // Beyond the core wires above, the protocol belongs to a PLUGIN. The
        // plugin host is the authority on which wires exist, so the decision
        // ASKS it — a core branch naming a vendor protocol would silently
        // mis-route every protocol it does not name.
        const plugin = getModelServicePlugin(wire);
        if (plugin) {
          this.providers.set(pConfig.name, createPluginProvider(plugin, pConfig));
        } else if (isPluginWire(wire)) {
          // Plugin protocol with no executor: keep the provider addressable and
          // fail honestly, so the console can point at /plugins instead of the
          // request dying against the wrong upstream.
          this.providers.set(pConfig.name, {
            name: pConfig.name,
            createCompletion: async () => {
              throw new Error(`Provider '${pConfig.name}' is on the ${wire} wire but the ${wire} plugin is not installed (console /plugins)`);
            },
          });
        } else {
          this.providers.set(pConfig.name, new OpenAIChatProvider(pConfig));
        }
      }
    }

    // Initialize models
    for (const mConfig of config.models || []) {
      this.registerModel(mConfig, mConfig.isDefaultInTier);
    }

    // Initialize custom model combos (after models so member resolution at
    // request time can find them; membership itself is resolved lazily)
    this.applyCombos(config.combos);

    // Initial committed member view (boot config; re-expanded so pools exist
    // before the first save-commit). All models are registered by now, so
    // combo-ref expansion / auto policy sees the full universe.
    if (this.mockMode) {
      this.committedMembers = this.expandedMemberRules(this.tierPolicies).tiers;
    } else {
      this.commitTierPolicies(this.tierPolicies);
    }

    // In mock testing mode, if no models provided, populate mock tier models
    if (this.mockMode && this.models.size === 0) {
      const mockT1: ModelRegistration = {
        id: 'mock-lite',
        provider: 'mock',
        upstreamModel: 'mock-lite',
        tier: 'lite',
        isDefaultInTier: true,
        pricing: { input: 0.2, cacheRead: 0.05, output: 0.8 },
      };
      const mockT2: ModelRegistration = {
        id: 'mock-plus',
        provider: 'mock',
        upstreamModel: 'mock-plus',
        tier: 'plus',
        isDefaultInTier: true,
        pricing: { input: 3.0, cacheRead: 0.75, output: 12.0 },
      };
      const mockT3: ModelRegistration = {
        id: 'mock-pro',
        provider: 'mock',
        upstreamModel: 'mock-pro',
        tier: 'pro',
        isDefaultInTier: true,
        pricing: { input: 15.0, cacheRead: 3.75, output: 60.0 },
      };
      const mockT4: ModelRegistration = {
        id: 'mock-ultra',
        provider: 'mock',
        upstreamModel: 'mock-ultra',
        tier: 'ultra',
        isDefaultInTier: true,
        pricing: { input: 30.0, cacheRead: 7.5, output: 120.0 },
      };
      this.registerModel(mockT1, true);
      this.registerModel(mockT2, true);
      this.registerModel(mockT3, true);
      this.registerModel(mockT4, true);
    }
  }

  public registerProvider(
    name: string,
    provider: LLMProvider,
    credentialChain?: CallCredential[],
    /** Boot config for the provider (baseUrl/headers/…). Required for wires
     *  whose executors read provider config at CALL time — the native System
     *  One decision path reads baseUrl + custom headers from here. Chat-wire
     *  executors bake their config into the LLMProvider instance, so for them
     *  this is informational (still recorded for the host index). */
    config?: ProviderConfig
  ): void {
    this.providers.set(name, provider);
    if (credentialChain?.length) this.credentialChains.set(name, credentialChain);
    this.circuitBreakerManager.registerCredentialChain(
      name,
      this.credentialChains.get(name)?.map((c) => c.keyHashPrefix) ?? []
    );
    if (config) {
      this.providerConfigs.set(name, config);
      this.providerHosts.set(name, hostOfBaseUrl(config.baseUrl));
    }
  }

  /**
   * Hot credential-chain refresh — the runtime twin of the boot-baked chain.
   * Credential-store mutations (console connect/disconnect/activate, credential
   * sync) call this so `getCredentialChain` reflects the store WITHOUT a
   * gateway restart. A non-empty chain replaces the entry wholesale (callers
   * snapshot the array they hold; in-flight requests keep serving on the old
   * reference — the Map swap is atomic under Bun's single thread). An EMPTY
   * chain deletes the entry: the provider degenerates to the pre-P3 head-baked
   * path (`config.apiKey`), which matches boot's head === baked-key invariant.
   * RAW KEYS IN MEMORY ONLY — same contract as `registerProvider`; never
   * serialize into a console/API surface.
   */
  public refreshCredentialChain(name: string, chain: readonly CallCredential[]): void {
    if (chain.length) this.credentialChains.set(name, [...chain]);
    else this.credentialChains.delete(name);
    this.circuitBreakerManager.registerCredentialChain(
      name,
      chain.map((c) => c.keyHashPrefix)
    );
  }

  public registerModel(model: ModelRegistration, isDefault = false): void {
    if (RESERVED_IDS.has(model.id)) {
      console.warn(`[Registry] Model id '${model.id}' is a reserved virtual model name — registration ignored.`);
      return;
    }
    if (this.combos.has(model.id)) {
      console.warn(`[Registry] Model id '${model.id}' shadows an existing combo id — the combo became unreachable.`);
    }
    this.models.set(model.id, model);
    this.circuitBreakerManager.registerModel(model);
    this.indexVariants(model);
    // an UNCLAIMED model (no home tier) must never become a tier's
    // representative — it joins no pool, so promoting it would hand routing a
    // model the pools themselves filter out. Explicit `isDefault` pinning stays
    // authoritative.
    if (model.tier === undefined && !isDefault) return;
    const home = model.tier;
    if (home !== undefined && (isDefault || !this.tierDefaults.has(home))) {
      this.tierDefaults.set(home, model);
    }
  }

  public getCircuitBreakerManager(): CircuitBreakerManager {
    return this.circuitBreakerManager;
  }

  /**
   * True when every dial is answered locally (see {@link execute}): there is no
   * outbound wire to scan for encodability, so a structural refusal would
   * describe a wire that is never used.
   */
  public get isMockMode(): boolean {
    return this.mockMode;
  }

  /**
   * Aggregate model availability across its credential chain:
   * the chain's credential prefixes feed `modelAvailability`, so a model whose
   * credentials are ALL tuple-OPEN/SUSPECT reads as unavailable. A model-scope
   * trip lands on every tuple, so the aggregate reads it as every prefix open.
   * Chain-less providers (config.yaml boot) pass an empty prefix list and the
   * aggregate degenerates to the sentinel-tuple check.
   */
  public modelAvailable(model: ModelRegistration): ModelAvailability {
    const chain = this.credentialChains.get(model.provider);
    const prefixes = chain?.map((c) => c.keyHashPrefix) ?? [];
    return this.circuitBreakerManager.modelAvailability(model.id, prefixes);
  }

  /**
   * Hot pool sync (provider-def saves / connect / disconnect): reconcile the
   * boot-built registry with a freshly built direct pool WITHOUT a restart —
   * the model-set analogue of `refreshCredentialChain`. Providers and chains
   * swap wholesale; models reconcile IN PLACE (existing registration objects
   * mutate, so session pins and in-flight references stay valid; removed ids
   * retire with their breaker tuples); the tier/combos view re-commits
   * afterwards. The variant index rebuilds via registerModel/indexVariants.
   */
  public applyDirectPool(
    instances: {
      name: string;
      provider: LLMProvider;
      config: ProviderConfig;
      credentialChain?: CallCredential[];
    }[],
    models: ModelRegistration[],
    withheld?: readonly WithheldModel[]
  ): void {
    // Installed BEFORE the mockMode early return: a mock registry must answer
    // withheld lookups too, or a mock-mode request would fall through to `auto`.
    this.setWithheldModels(withheld ?? []);
    if (this.mockMode) return;
    const keep = new Set(instances.map((i) => i.name));
    for (const name of Array.from(this.providers.keys())) {
      if (!keep.has(name)) {
        this.providers.delete(name);
        this.credentialChains.delete(name);
        this.providerConfigs.delete(name);
        this.providerHosts.delete(name);
        this.circuitBreakerManager.dropProviderState(name);
      }
    }
    for (const inst of instances) {
      // registerProvider only WRITES a chain when non-empty — a kept provider
      // whose fresh chain is empty must not keep its old (dead) keys routable.
      if (!inst.credentialChain || inst.credentialChain.length === 0) {
        this.credentialChains.delete(inst.name);
        this.circuitBreakerManager.registerCredentialChain(inst.name, []);
      }
      this.registerProvider(inst.name, inst.provider, inst.credentialChain, inst.config);
    }
    const nextIds = new Set(models.map((m) => m.id));
    for (const id of Array.from(this.models.keys())) {
      if (!nextIds.has(id)) this.retireModel(id);
    }
    for (const m of models) {
      const existing = this.models.get(m.id);
      if (existing) {
        // Replace-in-place, NOT Object.assign: a fresh record that OMITS a
        // provenance/capability key must not leave the old value routable.
        // Boot emits EITHER configTier OR autoTier, and reasoningDisableable /
        // pricing only when the vendor states them — Object.assign would keep
        // a stale autoTier (silently re-claiming a freshly pinned model), a
        // stale always-think fact, or a stale price forever after the source
        // changed. Identity is preserved (the Map entry and any held reference
        // stay valid) while absent keys are reset.
        for (const key of Object.keys(existing)) {
          if (!(key in m)) delete (existing as unknown as Record<string, unknown>)[key];
        }
        Object.assign(existing, m);
        this.indexVariants(existing);
      } else {
        this.registerModel(m, m.isDefaultInTier);
      }
    }
    // Re-commit the tier/combos view over the reconciled model set
    // (representatives and pools included).
    this.applyTierConfigNow();
    this.applyCombos(loadConfig().combos);
  }

  private retireModel(id: string): void {
    this.models.delete(id);
    for (const [tier, m] of Array.from(this.tierDefaults)) {
      if (m.id === id) this.tierDefaults.delete(tier);
    }
    for (const [siblingId, ref] of Array.from(this.variantIndex)) {
      if (ref.baseId === id) this.variantIndex.delete(siblingId);
    }
    this.circuitBreakerManager.dropModel(id);
  }

  /**
   * Model capability view for session-pin eviction ('available' /
   * 'recovering' / 'unavailable') — see
   * `CircuitBreakerManager.modelHealthView`; state reads are non-consuming.
   */
  public modelHealthView(model: ModelRegistration): ModelHealthView {
    const chain = this.credentialChains.get(model.provider);
    const prefixes = chain?.map((c) => c.keyHashPrefix) ?? [];
    return this.circuitBreakerManager.modelHealthView(model.id, prefixes);
  }

  public setDefaultTierModel(tier: TierLevel, model: ModelRegistration): void {
    this.models.set(model.id, model);
    this.tierDefaults.set(tier, model);
    this.circuitBreakerManager.registerModel(model);
    this.indexVariants(model);
  }

  public getModel(modelId: string): ModelRegistration | undefined {
    return this.models.get(modelId);
  }

  /** Install the withheld record that accompanies a pool apply. */
  public setWithheldModels(entries: readonly WithheldModel[]): void {
    this.withheldModels = entries.length > 0 ? buildWithheldModelView(entries) : EMPTY_WITHHELD_MODEL_VIEW;
  }

  /**
   * The withheld entry a requested id names, or undefined when the id is
   * routable, unknown, or a name some LIVE model still claims.
   *
   * The live checks are the point: the withheld index also keys variant
   * siblings (`<id>-<variant>`), `<id>#<variant>` and bare upstream names, and a
   * live model / variant / combo / bare-name hit must ALWAYS win over a withheld
   * one — withholding is a statement about the exact ids that left the pool,
   * never a shadow over a name that is still served.
   */
  public withheldModel(modelId: string): WithheldModel | undefined {
    if (!modelId) return undefined;
    if (this.models.has(modelId)) return undefined;
    if (this.variantIndex.has(modelId) || this.resolveVariantRef(modelId)) return undefined;
    if (this.combos.has(modelId)) return undefined;
    if (!modelId.includes('/') && this.getModelsByUpstreamName(modelId).length > 0) return undefined;
    return this.withheldModels.lookup(modelId);
  }

  /**
   * Resolve a BARE upstream name (no `provider/` prefix — how clients name a
   * model the way its own catalog does, e.g. `qwen3.8-flash`) to registered
   * models whose `upstreamModel` equals it. This is the second exact-match
   * tier after full-id lookup: several providers commonly expose the same
   * upstream name, so ALL hits are returned, ordered deterministically
   * (cheapest input price first, then id) — the first entry is the primary,
   * the rest are reachable through the same-tier failover pool. Names
   * containing `/` are rejected (those are full-id lookups, not bare names).
   *
   * `upstreamHost` (the proxy-interception target host, when the request
   * arrived through the MITM ingress proxy) disambiguates same-name models:
   * candidates whose provider baseUrl hostname matches the host win; when
   * nothing matches (hooked clients hit the gateway itself, unknown hosts)
   * the full hit list applies. Empty result = no registered model carries
   * that upstream name; the caller keeps its existing contract for that case.
   */
  public getModelsByUpstreamName(bareName: string, upstreamHost?: string): ModelRegistration[] {
    if (!bareName || bareName.includes('/')) return [];
    const hits: ModelRegistration[] = [];
    for (const m of this.models.values()) {
      if (m.upstreamModel === bareName) hits.push(m);
    }
    // Locale-independent tiebreak: strict code-unit order, not localeCompare.
    // Unpriced models sort last: an unknown price cannot claim to be the
    // cheapest, and `Infinity` keeps that ordering without inventing a number.
    const host = normalizeHostHeader(upstreamHost);
    const compareAvailablePriceId = (a: ModelRegistration, b: ModelRegistration): number =>
      (this.modelAvailable(b).available ? 1 : 0) - (this.modelAvailable(a).available ? 1 : 0) ||
      comparePriceThenId(a, b);
    if (host) {
      const scoped = hits.filter((m) => this.providerHosts.get(m.provider) === host);
      if (scoped.length > 0) return scoped.sort(compareAvailablePriceId);
    }
    return hits.sort(compareAvailablePriceId);
  }

  /** Raw provider config (any type) — used for provider baseUrl/apiKey
   *  lookup (e.g. boot-time provider registration). */
  public getProviderConfig(name: string): ProviderConfig | undefined {
    return this.providerConfigs.get(name);
  }

  /**
   * The provider's ordered credential chain (selection
   * priority order), or undefined when no chain was registered (mock/stub call
   * sites) — callers then use the baked config key.
   * Raw keys: in-process consumers only, never serialize.
   */
  public getCredentialChain(name: string): CallCredential[] | undefined {
    return this.credentialChains.get(name);
  }

  /**
   * Active credential (default credential = the boot-baked key). Providers without a
   * registered chain return undefined — behavior identical to reading
   * `getProviderConfig(name).apiKey` directly (single-key degeneracy).
   */
  public getActiveCredential(name: string): CallCredential | undefined {
    return this.credentialChains.get(name)?.[0];
  }

  /**
   * Why a model is rejected from every pool ('' = allowed). The ONLY pool
   * filter: the GLOBAL denylist (tiers.exclude) — unconditional, it outranks
   * even an explicit pin.
   */
  private policyRejectionReason(policies: TiersConfig | undefined, m: ModelRegistration): string {
    const exclude = policies?.exclude;
    if (exclude?.length && globMatchAny(exclude, m.id)) return 'exclude';
    return '';
  }

  /** True when the global pool denylist (`tiers.exclude`) vetoes `m`. */
  public isExcludedByTierPolicy(m: ModelRegistration): boolean {
    return Boolean(this.policyRejectionReason(this.tierPolicies, m));
  }

  /** Weight of a model inside a tier: from THIS tier's claiming member rule
   *  in the committed view (per-tier claim — a model in several tiers carries
   *  a weight per pool), default 1. */
  private weightFor(tier: TierLevel, modelId: string): number {
    const claim = claimInTier(tier, modelId, this.committedMembers);
    return claim ? normalizeMemberWeight(claim.rule.weight) : 1;
  }

  /** Effective selection strategy: explicit config wins, default priority. */
  private selectionStrategy(tier: TierLevel): SelectionStrategy {
    return normalizeSelectionStrategy(this.tierPolicies?.[tier]?.selection);
  }

  /**
   * Primary pick inside a tier, driven by the tier's selection strategy:
   * - priority (default): first healthy candidate in chain order (= member
   *   list order)
   * - weighted_round_robin: smooth WEIGHTED round-robin — weight = the
   *   claiming member rule's weight (default 1), served in proportion, evenly
   *   interleaved
   * - round_robin: plain sequential round-robin — equal turns, weights ignored
   * `weighted_round_robin` and `round_robin` share ONE smooth round-robin core
   * (combos use it too); only the weight policy differs.
   * The failover chain order is strategy-independent (buildTierPoolEntries:
   * rule weight desc, then rule list order).
   */
  private pickPrimary(
    models: ModelRegistration[],
    tier: TierLevel,
    costOrder = false,
    capabilityKey?: string,
  ): ModelRegistration {
    const strategy = this.selectionStrategy(tier);
    // Cost mode (ADR-0001 §2): restrict the pool to the CHEAPEST price bucket
    // BEFORE the strategy runs, so a pricier member is never selected ahead of
    // a cheaper one — under `priority` too. `priority` returns a head, and a
    // caller list (widened access pool, model-access expansion) is not
    // guaranteed to be price-sorted, so the bucket anchor is the
    // lexicographically CHEAPEST member rather than `models[0]`. Equal-priced
    // members keep sharing turns (rotation draws inside the bucket).
    let pool = models;
    if (costOrder && models.length > 1) {
      const cheapest = models.reduce((best, m) => (comparePriceBucket(m, best) < 0 ? m : best), models[0]);
      const bucket = models.filter((m) => samePriceBucket(m, cheapest));
      if (bucket.length > 0) pool = bucket;
    }
    // `priority` never touches a cursor. The rotation strategies ALWAYS go
    // through the core — including a single-member pool, whose identity check
    // resets a stale vector after a shrink (a short-circuit here would strand
    // credit accumulated before it).
    if (strategy === 'priority') return pool[0];
    const weightOf = strategy === 'weighted_round_robin' ? (m: ModelRegistration) => this.weightFor(tier, m.id) : () => 1;
    // Separate cursors per price projection AND capability slice so alternating
    // multimodal and text-only traffic never resets the other pool's rotation.
    const capSuffix = capabilityKey ? `:cap=${capabilityKey}` : '';
    return this.tierRr.pick(`${tier}:${strategy}${costOrder ? ':cost' : ''}${capSuffix}`, pool, (m) => m.id, weightOf);
  }

  /**
   * Strategy-aware leader over an ALREADY-FILTERED candidate list. `getModelForTier`
   * assembles the pool (health, denylist, cross-tier fallback) and then picks;
   * this is the pure pick for a chain whose pool was filtered elsewhere
   * (model access, widening) — the serving chain must lead with this model.
   */
  public pickLeader(
    tier: TierLevel,
    candidates: ModelRegistration[],
    costOrder = false,
    capabilityKey?: string,
  ): ModelRegistration {
    return this.pickPrimary(candidates, tier, costOrder, capabilityKey);
  }

  /**
   * Chain order for a ready candidate list: the strategy-selected leader first,
   * then the remaining members in their existing order. `priority` leaves the
   * list untouched (its head already leads); only the rotation strategies
   * reorder, and the failover walk after the head is unchanged.
   */
  public orderChain(
    tier: TierLevel,
    candidates: ModelRegistration[],
    costOrder = false,
    capabilityKey?: string,
  ): ModelRegistration[] {
    if (candidates.length === 0) return candidates;
    const leader = this.pickPrimary(candidates, tier, costOrder, capabilityKey);
    return [leader, ...candidates.filter((m) => m.id !== leader.id)];
  }

  /**
   * Per-tier pool construction — the ONE membership read for a single tier.
   * Membership is a PER-TIER projection of the member lists: every rule in
   * THIS tier's list claims models independently of the other tiers, so a
   * model (or a combo's expanded members) may join several pools at once.
   * Hand-configured models (no autoTier stamp) never move: their explicit
   * tier is permanent. They join exactly their explicit tier, with weight
   * from this tier's matching rule when one exists (default 1). Chain order =
   * claiming-rule weight
   * (desc) then rule list position (asc); entries carry the claiming rule's
   * weight and effortMap — the translation that applies when the model
   * serves from THIS pool.
   */
  private buildTierPoolEntries(
    tier: TierLevel,
    members: Record<TierLevel, TierMemberRule[]>,
    order: 'declared' | 'cheapest' = 'declared',
  ): { model: ModelRegistration; weight: number; effortMap?: EffortMap; rank: number }[] {
    const entries: { model: ModelRegistration; weight: number; effortMap?: EffortMap; rank: number }[] = [];
    for (const m of this.models.values()) {
      if (!m.autoTier) {
        // Hand-configured model: explicit tier, member rules never move it.
        if (m.tier !== tier) continue;
        const claim = claimInTier(tier, m.id, members);
        entries.push({
          model: m,
          weight: claim ? normalizeMemberWeight(claim.rule.weight) : 1,
          effortMap: m.effortMap,
          rank: m.isDefaultInTier ? 0 : m.priority ?? 10,
        });
        continue;
      }
      const claim = claimInTier(tier, m.id, members);
      if (!claim) continue;
      entries.push({
        model: m,
        weight: normalizeMemberWeight(claim.rule.weight),
        effortMap: claim.rule.effortMap,
        rank: claim.index,
      });
    }
    // `declared` = weight desc then rule-list order (the operator's own chain).
    // `cheapest` = price first, then the declared order INSIDE a price bucket
    // (cost mode only, ADR-0001 §2; see providers/price-order.ts).
    entries.sort(
      (a, b) =>
        (order === 'cheapest' ? comparePriceBucket(a.model, b.model) : 0) ||
        b.weight - a.weight ||
        a.rank - b.rank
    );
    return entries;
  }

  /**
   * The effort translation that applies when `model` serves from `tier`'s
   * pool: the claiming rule's effortMap in THAT tier (a model holding
   * membership in several tiers translates differently per pool).
   * Hand-configured models keep their stored translation; a model absent from
   * this tier (escalation-tail resolution) falls back to the stored home-tier
   * translation.
   */
  public effortMapFor(model: ModelRegistration, tier: TierLevel): EffortMap | undefined {
    if (!model.autoTier) return model.effortMap;
    const claim = claimInTier(tier, model.id, this.committedMembers);
    if (claim) return claim.rule.effortMap; // this pool's rule is authoritative (undefined = passthrough)
    return model.effortMap; // serving outside its pools — home-tier translation
  }

  /**
   * Every tier whose member list claims the model — the multi-membership
   * view behind the catalog's `tiers` array and tier-expanded model-access
   * checks. Hand-configured models expose exactly their explicit tier.
   */
  public tiersOf(model: ModelRegistration): TierLevel[] {
    if (!model.autoTier) return model.tier === undefined ? [] : [model.tier];
    return matchingTiers(model.id, this.committedMembers);
  }

  /**
   * Runtime tier membership replay — membership is pure file-derived data
   * (config `tiers[t].members`), replayed against each model id on
   * pool resolution instead of waiting for a gateway restart. Model UNIVERSE
   * (providers/credentials/wire) stays a boot snapshot.
   */

  /** Hot-path guard: replay member lists + the combo map + policies at most every 2 seconds. */
  private maybeRefreshMembers(): void {
    if (!this.autoRefreshMembers) return;
    const now = Date.now();
    if (now - this.lastMembersRefreshAt < 2000) return;
    this.lastMembersRefreshAt = now;
    try {
      const fresh = loadConfig();
      // Combos share the hand-edited-YAML safety net: a combo write that
      // bypasses the console save paths (hand edit, direct saveConfig
      // callers) must not stay invisible to routing until the next save
      // event. Applied BEFORE the tier replay — combo-ref expansion reads
      // the combo map. Mock mode excepted: hermetic registries never couple
      // to disk. applyCombos self-skips on an unchanged section.
      if (!this.mockMode) this.applyCombos(fresh.combos);
      this.commitTierPolicies(fresh.tiers || {});
    } catch {
      // transient config/IO error — keep the current membership
    }
  }

  /** Latest committed `tiers` config (snapshot; updated by applyTierConfigNow / maybeRefreshMembers). */
  public getTierPolicies(): TiersConfig {
    return this.tierPolicies;
  }

  /** Configured `routing.auto.allowedTiers` list (undefined = all four rungs). */
  public getAutoAllowedTiers(): TierLevel[] | undefined {
    const allowed = this.config.routing?.auto?.allowedTiers;
    return Array.isArray(allowed) ? [...allowed] : undefined;
  }

  /** Test hook: silence the lazy config re-read (explicit reclassifyTiers still works). */
  public setAutoRefreshMembers(on: boolean): void {
    this.autoRefreshMembers = on;
  }

  /** Registered member refs of one combo (config order, deduped, unregistered
      dropped), each carrying its OWN effortMap — null when the ref is dead:
      unknown id, operator-disabled, or shadowed by a registered model. */
  private comboMemberRefs(comboId: string): ComboRefHit | null {
    const combo = this.combos.get(comboId);
    if (!combo || combo.disabled === true || this.models.has(comboId)) return null;
    return { members: comboMemberRefsOf(combo, (id) => this.models.has(id)) };
  }

  /** Per-member thinking-level translations of one combo, keyed by member id
      (ADR-0003). Consumed by the directly-addressed combo path, which has no
      pool context to re-derive from. Empty when the combo is unknown/dead or
      declares no member tables. */
  public comboEffortMaps(comboId: string): Map<string, EffortMap> {
    const out = new Map<string, EffortMap>();
    for (const member of this.comboMemberRefs(comboId)?.members ?? []) {
      if (member.effortMap) out.set(member.id, member.effortMap);
    }
    return out;
  }

  /**
   * The ONE member-rule read view: `tiers.<t>.members` with `combo:<id>` refs
   * expanded in place and hand-written FULL ids pinned exact. Every membership
   * consumer (claims, weights, pools, boot, save checks) must read through this
   * so pools stay physical-model lists while config keeps the operator's
   * declared references. Exact pinning is a PROJECTION concern, not a config
   * write: the stored `tiers` keeps the operator's plain pattern.
   */
  public expandedMemberRules(policies: TiersConfig | undefined): ExpandedMembers {
    const resolved = withResolvedMembershipMode(policies);
    const expanded = expandComboRefs(resolveTierMembers(resolved).tiers, (id) => this.comboMemberRefs(id));
    const registered = new Set<string>();
    for (const id of this.models.keys()) registered.add(id.toLowerCase());
    const manual = {
      dead: expanded.dead.filter((d) => !isAutoTier(resolved, d.tier)),
      tiers: markExactFullIds(expanded.tiers, (id) => registered.has(id.toLowerCase())),
    };
    if (!hasAnyAutoTier(resolved)) return manual;
    const auto = autoMembersToRules(
      computeAutoTierMembership(
        this.models.values(),
        (model) => lookupCatalogFacts(this.catalogFacts, model),
        resolved,
      ),
    );
    return { dead: manual.dead, tiers: overlayMembershipRules(resolved, manual.tiers, auto) };
  }

  /** Replace the catalog-facts cache auto membership reads. */
  public setCatalogFactsFromProviders(providers: CatalogProviderRecord[]): void {
    this.catalogFacts = catalogFactsFromRecords(providers);
    this.catalogFactsRevision += 1;
  }

  public getCatalogFactsRevision(): number {
    return this.catalogFactsRevision;
  }

  public getAutoDecision(): AutoTierDecision | null {
    return this.lastAutoDecision;
  }

  /** Ephemeral auto projection for console preview — never commits. */
  public previewAutoDecision(policies: TiersConfig | undefined): AutoTierDecision | null {
    if (!hasAnyAutoTier(policies)) return null;
    return computeAutoTierMembership(
      this.models.values(),
      (model) => lookupCatalogFacts(this.catalogFacts, model),
      policies,
    );
  }

  /**
   * Commit `tiers` into the live pool view. Unchanged membership is a no-op
   * so a catalog tick that did not move any fact cannot reset rotation
   * cursors or rewrite home tiers.
   */
  private commitTierPolicies(tiers: TiersConfig | undefined): void {
    const policies = withResolvedMembershipMode(tiers);
    this.tierPolicies = policies;
    const expanded = this.expandedMemberRules(policies);
    this.lastAutoDecision = hasAnyAutoTier(policies)
      ? computeAutoTierMembership(
          this.models.values(),
          (model) => lookupCatalogFacts(this.catalogFacts, model),
          policies,
        )
      : null;
    const fingerprint = MEMBER_TIER_ORDER.map((tier) =>
      `${tier}:${policies[tier]?.membershipMode ?? ''}:${expanded.tiers[tier].map((r) => `${r.pattern}:${r.weight ?? 1}`).join(',')}`,
    ).join('|') + `|ex:${(policies.exclude ?? []).join(',')}|models:${[...this.models.keys()].sort().join(',')}|auto:${this.lastAutoDecision?.fingerprint ?? ''}`;
    if (fingerprint === this.membersFingerprint) return;
    this.membersFingerprint = fingerprint;
    this.reclassifyTiers(expanded.tiers);
  }

  /**
   * COMMIT path — the only one that rewrites live pool membership. Called on
   * every config-save event (console routes) so edits take effect immediately;
   * the lazy maybeRefreshMembers replay (tiers AND combos) remains only as
   * the out-of-band (hand-edited YAML) safety net.
   */
  public applyTierConfigNow(): void {
    if (this.mockMode) return;
    const tiers = loadConfig().tiers || {};
    this.lastMembersRefreshAt = Date.now(); // the file was just read — skip the TTL replay
    this.commitTierPolicies(tiers);
  }

  /** Replays the member lists over every stamped model and stores
   * them as the committed pool view (buildTierPoolEntries reads exactly this
   * snapshot). What is stored per model is the DERIVED HOME view used by
   * single-tier consumers (pinned force_tier, tier-keyed reporting,
   * model-access tier expansion): `tier` = first claim in tier order
   * lite→plus→pro→ultra, with that claim's chain data and effortMap.
   * Representatives are refreshed from the per-tier pools afterwards. */
  public reclassifyTiers(members: Record<TierLevel, TierMemberRule[]>): void {
    if (this.mockMode) return;
    this.committedMembers = members;
    for (const m of this.models.values()) {
      if (!m.autoTier) continue; // hand-configured: never moved
      const home = claimModel(m.id, members);
      if (home === 'unclassified') {
        m.tier = undefined;
        m.isDefaultInTier = false;
        delete m.effortMap;
        continue;
      }
      m.tier = home.tier;
      m.priority = home.index + 1; // home list order (derived view)
      m.isDefaultInTier = home.index === 0; // the home list leader
      if (home.rule.effortMap) m.effortMap = home.rule.effortMap;
      else delete m.effortMap;
    }
    // Representatives = leading model of each tier's per-tier pool (weight desc,
    // then rule-list order) — a model leading tier X need not lead its home
    // tier's list once pools can overlap.
    for (const tier of MEMBER_TIER_ORDER) {
      const head = this.buildTierPoolEntries(tier, members)[0]?.model;
      if (head) this.tierDefaults.set(tier, head);
      else this.tierDefaults.delete(tier);
    }
  }

  /**
   * Returns all candidate models registered for a given tier, in chain order
   * (member-list order). If healthyOnly is true, only returns models
   * where the circuit breaker allows execution. The global denylist
   * (tiers.exclude) is applied first; models no member list claims (no home
   * tier) join no pool. Membership is the per-tier projection
   * (buildTierPoolEntries) — a model may serve in several tiers at once.
   */
  public getCandidateModelsForTier(
    tier: TierLevel,
    healthyOnly = true,
    opts?: { decisionSurface?: boolean; costOrder?: boolean; capabilities?: RequestCapabilities }
  ): ModelRegistration[] {
    this.maybeRefreshMembers();
    const models = this.tierPoolEntries(tier, healthyOnly, opts).map(({ model }) => model);
    if (!opts?.capabilities) return models;
    return filterCapableModels(models, opts.capabilities).eligible;
  }

  /**
   * Search `startTier` and — when allowed — strictly HIGHER tiers ascending
   * (`lite -> plus -> pro -> ultra`) for models satisfying `capabilities`.
   * Never steps down automatically (ADR-0011 section 6).
   */
  public findCapableModelsAcrossTiers(
    startTier: TierLevel,
    capabilities: RequestCapabilities,
    opts?: {
      healthyOnly?: boolean;
      costOrder?: boolean;
      maxTier?: TierLevel;
      allowedTiers?: readonly TierLevel[];
      sameTierOnly?: boolean;
      modelAccess?: ModelAccessConfig;
      admits?: (model: ModelRegistration) => boolean;
    },
  ): {
    tier: TierLevel;
    pool: ModelRegistration[];
    primaryPool: ModelRegistration[];
    escalated: boolean;
  } | null {
    this.maybeRefreshMembers();
    const healthyOnly = opts?.healthyOnly ?? true;
    const costOrder = opts?.costOrder ?? false;
    const allowedSet = opts?.allowedTiers ? new Set<TierLevel>(opts.allowedTiers) : undefined;
    const order: TierLevel[] = [startTier];
    if (!opts?.sameTierOnly) {
      for (const t of MEMBER_TIER_ORDER) {
        if (TIER_RANK[t] <= TIER_RANK[startTier]) continue;
        if (opts?.maxTier !== undefined && TIER_RANK[t] > TIER_RANK[opts.maxTier]) continue;
        if (allowedSet && !allowedSet.has(t)) continue;
        order.push(t);
      }
    }
    for (const tier of order) {
      const raw = this.tierPoolEntries(tier, healthyOnly, { costOrder }).map(({ model }) => model);
      let accessible = opts?.modelAccess
        ? raw.filter((m) => isModelAllowedInTiers(m.id, opts.modelAccess, this.tiersOf(m)))
        : raw;
      if (opts?.admits) accessible = accessible.filter(opts.admits);
      if (accessible.length === 0) continue;
      const filtered = filterCapableModels(accessible, capabilities);
      if (filtered.eligible.length > 0) {
        return {
          tier,
          pool: filtered.eligible,
          primaryPool: filtered.primaryPool,
          escalated: tier !== startTier,
        };
      }
    }
    return null;
  }

  /**
   * Pick a model that can serve `requested` effort. Returns the highest-effort
   * model that still satisfies the request (never upgrades above the requested
   * level — that's dishonest). If no candidate in the tier supports any
   * effort, expands the search across all healthy tiers so a model that
   * happens to live in the wrong tier pool (typical when a thinking-capable
   * model was categorized as `plus` but the client requested `high` from the
   * `pro` pool) can still serve.
   *
   * Returns `{ model, actualEffort, degraded }`:
   *   - `model`         the chosen ModelRegistration
   *   - `actualEffort`  the highest effort ≤ requested that `model` supports;
   *                      `none` when the model can't do explicit thinking
   *   - `degraded`      true if `actualEffort` rank < `requested` rank
   *
   * Returns `null` when:
   *   - the requested effort is `none` AND the tier is fully empty, or
   *   - no candidate in the tier OR cross-tier fallback can serve ANY
   *     explicit effort ≤ requested. Per the honesty contract, an over-spec
   *     pool (one whose supported set sits above the requested level) is
   *     NOT a valid match — we'd rather let the orchestrator pick a
   *     different route than silently drop to `none`.
   *
   * `maxTier` bounds Pass 2 (the cross-tier search): no tier ranked above it
   * may serve. Cost mode passes COST_MODE_TIER_CEILING so an effort the lite
   * pool cannot satisfy can never spend a pro/ultra model (ADR-0001 §28).
   * Defaulting to undefined keeps the unrestricted cross-tier search for
   * smart/quality and for direct registry callers.
   *
   * `sameTierOnly` disables Pass 2 entirely: the request is served from THIS
   * tier or not at all. A `same_tier_only` failover policy and a client-forced
   * tier both demand it — a forced lite must never be widened onto a plus/pro
   * model by an effort-aware pick (ADR-0014).
   */
  public pickModelForEffort(
    tier: TierLevel,
    requested: ReasoningEffort,
    healthyOnly = true,
    costOrder = false,
    maxTier?: TierLevel,
    sameTierOnly = false,
    capabilities?: RequestCapabilities,
    opts?: {
      allowedTiers?: readonly TierLevel[];
      modelAccess?: ModelAccessConfig;
      admits?: (model: ModelRegistration) => boolean;
    },
  ): { model: ModelRegistration; actualEffort: ReasoningEffort; degraded: boolean; tier: TierLevel } | null {
    // An explicit empty list allows no cross-tier walk (same as
    // findCapableModelsAcrossTiers); only an omitted list widens.
    const allowedSet = opts?.allowedTiers ? new Set<TierLevel>(opts.allowedTiers) : undefined;
    const filterAllowed = (entries: ReturnType<ProviderRegistry['tierPoolEntries']>) => {
      let out = entries;
      if (opts?.modelAccess) {
        out = out.filter((e) => isModelAllowedInTiers(e.model.id, opts.modelAccess, this.tiersOf(e.model)));
      }
      if (opts?.admits) {
        out = out.filter((e) => opts.admits!(e.model));
      }
      return out;
    };
    const filterEntries = (entries: ReturnType<ProviderRegistry['tierPoolEntries']>) => {
      if (!capabilities?.hasHardRequirements) return { confirmed: entries, unknown: [] as typeof entries };
      const confirmed: typeof entries = [];
      const unknown: typeof entries = [];
      for (const e of entries) {
        const verdict = evaluateModelCapability(e.model, capabilities);
        if (verdict.status === 'supported') confirmed.push(e);
        else if (verdict.status === 'unknown') unknown.push(e);
      }
      return { confirmed, unknown };
    };
    const matchEntries = (entries: ReturnType<ProviderRegistry['tierPoolEntries']>, targetTier: TierLevel) => {
      const allowedEntries = filterAllowed(entries);
      if (!capabilities?.hasHardRequirements) {
        const match = this.bestEffortMatch(allowedEntries, requested);
        return match ? { ...match, tier: targetTier } : null;
      }
      const { confirmed, unknown } = filterEntries(allowedEntries);
      // Prefer confirmed-capable models over unknown ones when matching effort.
      const match = this.bestEffortMatch(confirmed, requested) ?? this.bestEffortMatch(unknown, requested);
      return match ? { ...match, tier: targetTier } : null;
    };

    if (requested === 'none') {
      // No thinking requested. Legacy pass-through (any model) UNLESS a
      // member rule maps `none` to a real level (e.g. none→high):
      // then the mapped candidates compete and the mapped level is served.
      const entries = filterAllowed(this.tierPoolEntries(tier, healthyOnly, { costOrder }));
      const { confirmed, unknown } = filterEntries(entries);
      const eligible = capabilities?.hasHardRequirements ? [...confirmed, ...unknown] : entries;
      if (eligible.some((e) => applyEffortMap(e.effortMap, 'none') !== 'none')) {
        const mapped = matchEntries(entries, tier);
        if (mapped) return mapped;
      }
      // Pass-through head is NOT a selection: the caller's per-request chain
      // head is the one real pick, so reading the rotation cursor here would
      // advance it twice per request and serve every second draw. The pool
      // head (all health levels, never drawn) is the same model the chain
      // would lead with.
      const fallbackEntries = filterAllowed(this.tierPoolEntries(tier, false, { costOrder }));
      const fallbackEligible = capabilities?.hasHardRequirements
        ? (() => {
            const f = filterEntries(fallbackEntries);
            return [...f.confirmed, ...f.unknown];
          })()
        : fallbackEntries;
      const head =
        (confirmed[0] ?? unknown[0] ?? eligible[0])?.model ??
        fallbackEligible[0]?.model;
      if (head) return { model: head, actualEffort: 'none', degraded: false, tier };
      // Pool empty at every health level: keep the getter's cross-tier /
      // throw contract. When caller opts restrict access/tiers/admits, return
      // null so the caller's own pool logic handles denial/escalation.
      if (opts?.modelAccess || opts?.admits || allowedSet) return null;
      const m = this.getModelForTier(tier, healthyOnly, costOrder, capabilities);
      if (m) return { model: m, actualEffort: 'none', degraded: false, tier };
      return null;
    }

    // Pass 1: pick from the requested tier (each candidate is first translated
    // by ITS pool's effortMap, then capability-clamped — see bestEffortMatch).
    const tierPick = matchEntries(this.tierPoolEntries(tier, healthyOnly, { costOrder }), tier);
    if (tierPick) return tierPick;

    // Pass 2: cross-tier fallback — search all tiers in tier-rank order
    // (highest first) for any healthy thinking-capable model. Per design
    // decision 2026-10: cross-tier mixing is allowed; the actual model is
    // still reported in the response so the caller sees the truth. `maxTier`
    // caps that walk (cost mode must never spend above its ceiling).
    // `sameTierOnly` refuses the walk outright — the tier is a hard bound, not
    // a preference (same_tier_only policy / a client-forced tier).
    if (sameTierOnly) return null;
    const tierOrder = TIER_DESCENDING_ORDER;
    for (const t of tierOrder) {
      if (t === tier) continue;
      if (maxTier !== undefined && TIER_RANK[t] > TIER_RANK[maxTier]) continue;
      if (allowedSet && !allowedSet.has(t)) continue;
      const pick = matchEntries(this.tierPoolEntries(t, healthyOnly, { costOrder }), t);
      if (pick) return pick;
    }
    return null;
  }

  /** Denylist- and health-filtered per-tier pool entries (see
   *  buildTierPoolEntries); the effortMap on each entry is the translation
   *  that applies when the model serves from THIS tier's pool.
   *  DECISION-WIRE EXCLUSION (ADR-0008 §7): models on wire 'systemone' can
   *  only answer the decision protocol — they are filtered out of every CHAT
   *  pool read (the default) so routing never pins one and blames the
   *  upstream for the gateway's own wire mismatch; the decision surface
   *  passes `decisionSurface: true` to see them. */
  private tierPoolEntries(
    tier: TierLevel,
    healthyOnly: boolean,
    opts?: { decisionSurface?: boolean; costOrder?: boolean }
  ) {
    return this.buildTierPoolEntries(tier, this.committedMembers, opts?.costOrder ? 'cheapest' : 'declared')
      .filter(({ model }) => opts?.decisionSurface === true || model.wire !== 'systemone')
      .filter(({ model }) => !this.policyRejectionReason(this.tierPolicies, model))
      .filter(({ model }) => !healthyOnly || this.modelAvailable(model).available);
  }

  /**
   * Best candidate for `requested` under the translation contract: each
   * candidate is first TRANSLATED by its pool entry's effortMap, then matched
   * against its declared capability under `routing.effortFallback`. Candidates
   * whose match yields `'none'` while the mapped target was a real level are
   * skipped — the honesty contract still forbids silently dropping requested
   * thinking. Ordering follows the policy: `down` keeps the historical signed
   * gap (rank(requested) − rank(actual); a mapped-UP candidate has a negative
   * gap and wins); `up` prefers the nearest declared rung ABOVE the ask, then
   * the nearest below; `nearest` takes the smallest absolute distance, a tie
   * preferring the lower rung. Ties fall to pool order.
   */
  private bestEffortMatch(
    pool: { model: ModelRegistration; effortMap?: EffortMap }[],
    requested: ReasoningEffort,
  ): { model: ModelRegistration; actualEffort: ReasoningEffort; degraded: boolean } | null {
    const reqRank = EFFORT_LADDER.indexOf(requested);
    const fallback = this.config.routing?.effortFallback ?? DEFAULT_ROUTING_EFFORT_FALLBACK;
    const scoreOf = (actualRank: number): number => {
      const diff = actualRank - reqRank;
      if (fallback === 'up') return diff >= 0 ? diff : reqRank - actualRank + EFFORT_LADDER.length;
      if (fallback === 'nearest') return Math.abs(diff) * 2 + (diff > 0 ? 1 : 0);
      return -diff;
    };
    let best: { model: ModelRegistration; actualEffort: ReasoningEffort; score: number } | null = null;
    for (const { model: m, effortMap } of pool) {
      const target = applyEffortMap(effortMap, requested);
      if (target === 'none') {
        // Explicit translation to none (or an unmapped `none` request):
        // serves without thinking. NOT skipped on requested !== 'none' —
        // mapping TO none is an explicit operator choice.
        const score = scoreOf(0);
        if (best === null || score < best.score) best = { model: m, actualEffort: 'none', score };
        continue;
      }
      const supported = modelSupportsEfforts(m.supportedReasoningEfforts, m.supportsReasoningEffort, m.reasoningDisableable);
      if (!supported) continue; // no explicit effort control → cannot serve a mapped level
      // Routing deliberately passes no always-think floor: this is where an
      // unreachable ask means SKIP the candidate. The always-think floor
      // belongs to the sites that must serve one fixed model
      // (orchestrator / directives), not here.
      const actual = matchEffortToSupport(target, supported, false, fallback);
      if (actual === 'none') continue; // capability can't reach any real level → skip
      const score = scoreOf(EFFORT_LADDER.indexOf(actual));
      if (best === null || score < best.score) {
        best = { model: m, actualEffort: actual, score };
      }
    }
    if (!best) return null;
    return {
      model: best.model,
      actualEffort: best.actualEffort,
      degraded: EFFORT_LADDER.indexOf(best.actualEffort) < reqRank,
    };
  }

  public getModelForTier(
    tier: TierLevel,
    healthyOnly = true,
    costOrder = false,
    capabilities?: RequestCapabilities,
  ): ModelRegistration {
    const capKey = capabilities?.fingerprint || undefined;
    const rawHealthy = this.getCandidateModelsForTier(tier, healthyOnly, { costOrder });
    if (rawHealthy.length > 0) {
      const filtered = filterCapableModels(rawHealthy, capabilities);
      if (filtered.primaryPool.length > 0) {
        return this.pickPrimary(filtered.primaryPool, tier, costOrder, capKey);
      }
      if (!capabilities?.hasHardRequirements) {
        return this.pickPrimary(rawHealthy, tier, costOrder, capKey);
      }
    }
    // If healthyOnly was true and no healthy capable models found, try all-health in tier
    if (healthyOnly) {
      const rawAny = this.getCandidateModelsForTier(tier, false, { costOrder });
      if (rawAny.length > 0) {
        const filtered = filterCapableModels(rawAny, capabilities);
        if (filtered.primaryPool.length > 0) {
          return this.pickPrimary(filtered.primaryPool, tier, costOrder, capKey);
        }
      }
    }
    // If this tier HAS members but every one explicitly lacks the required
    // capability, return the tier head so downstream cross-tier escalation or
    // media placeholder fallback handles it cleanly instead of throwing.
    if (capabilities?.hasHardRequirements) {
      const rawAny = this.getCandidateModelsForTier(tier, healthyOnly, { costOrder });
      const fallbackRaw = rawAny.length > 0 ? rawAny : this.getCandidateModelsForTier(tier, false, { costOrder });
      if (fallbackRaw.length > 0) {
        return this.pickPrimary(fallbackRaw, tier, costOrder, undefined);
      }
    }
    // the requested tier is EMPTY (a real possibility now that there
    // is no residual catch-all). Degradation is still possible — routing must
    // not hard-fail on a config the user can legitimately write — but it is
    // NEVER silent: the cross-tier step is logged with the reason.
    //
    // COST MODE (ADR-0001 §2) bounds the walk: `costOrder` clamps every
    // landing to COST_MODE_TIER_CEILING, and a 'never' costEscalation policy
    // pins the walk to tiers at or below the requested one — a cost pin must
    // never be repaired onto pro/ultra money just because lite is empty.
    const cfg = this.tierPolicies ? loadConfig() : undefined;
    const escalate = cfg?.fallback?.escalateTier ?? 'plus';
    const hardPin = costOrder && cfg?.routing?.costEscalation === 'never';
    const maxRank = !costOrder
      ? Number.POSITIVE_INFINITY
      : hardPin
        ? TIER_RANK[tier]
        : TIER_RANK[COST_MODE_TIER_CEILING];
    const order: TierLevel[] = [escalate, 'plus', 'lite', 'pro', 'ultra'];
    const chain = order.filter(
      (t, i, all) => t !== tier && all.indexOf(t) === i && TIER_RANK[t] <= maxRank
    );
    for (const step of chain) {
      // Cost mode prefers the step's CHEAPEST pool head (a peek — never a
      // rotation draw) over the declared-order representative, so the degraded
      // landing honours the price axis the rest of the cost-mode primitives
      // sort by (the tierDefaults table is built in declared order).
      const stepCandidates = this.getCandidateModelsForTier(step, true, { costOrder, capabilities });
      const rep = costOrder
        ? stepCandidates[0] ?? this.tierDefaults.get(step)
        : (capabilities?.hasHardRequirements ? stepCandidates[0] : undefined) ?? this.tierDefaults.get(step);
      if (rep && rep.tier !== undefined) {
        console.warn(`[Registry] Tier '${tier}' has no candidate model — falling back to '${step}' (${rep.id}), reason=empty-pool`);
        return rep;
      }
    }
    // Last resort: prefer an in-budget model before a model that would breach
    // the cost ceiling / a hard pin.
    const any =
      Array.from(this.models.values()).find(
        (m) => m.tier !== undefined && TIER_RANK[m.tier] <= maxRank
      ) ?? Array.from(this.models.values()).find((m) => m.tier !== undefined);
    if (!any) {
      throw new Error(`No routable models registered (no model's tier membership is claimed by any pool).`);
    }
    console.warn(`[Registry] Tier '${tier}' has no candidate model — falling back to the first registered model (${any.id}), reason=empty-pool`);
    return any;
  }

  public getAllModels(): ModelRegistration[] {
    return Array.from(this.models.values());
  }

  // ─── Model variants (sibling ids) ───────────────────────────────────────

  /**
   * Maintain the sibling-id index for a (re)registered model:
   *  - a REAL registered model id always beats a sibling id (registering
   *    `base-low` as a model drops the `base-low` sibling mapping);
   *  - re-registration replaces the model's previous sibling set;
   *  - sibling ids shadowed by models / reserved virtual ids are skipped.
   */
  private indexVariants(model: ModelRegistration): void {
    if (this.variantIndex.has(model.id)) {
      console.warn(`[Registry] Model id '${model.id}' shadows a variant sibling id — the sibling mapping was dropped.`);
      this.variantIndex.delete(model.id);
    }
    for (const [siblingId, ref] of this.variantIndex) {
      if (ref.baseId === model.id) this.variantIndex.delete(siblingId);
    }
    for (const variant of model.variants || []) {
      const siblingId = `${model.id}-${variant.id}`;
      if (
        this.models.has(siblingId) ||
        this.variantIndex.has(siblingId) ||
        RESERVED_IDS.has(siblingId)
      ) {
        continue;
      }
      this.variantIndex.set(siblingId, { baseId: model.id, variant });
    }
  }

  /**
   * Resolve a variant reference to its base model + variant:
   *  - sibling id form `<baseId>-<variantId>` (as advertised by /v1/models);
   *  - explicit syntax form `<baseId>#<variantId>`.
   * Callers check exact registered models FIRST — a real id always wins.
   * Returns null when nothing matches; the caller decides whether that means
   * a hard error (`#` syntax must not silently degrade) or plain auto-routing
   * fallback (unregistered names keep the existing contract).
   */
  public resolveVariantRef(modelId: string): { base: ModelRegistration; variant: ModelVariant } | null {
    if (!modelId) return null;
    // A user-authored combo id keeps its own semantics on collision.
    if (this.combos.has(modelId)) return null;
    const sibling = this.variantIndex.get(modelId);
    if (sibling) {
      const base = this.models.get(sibling.baseId);
      if (base) return { base, variant: sibling.variant };
    }
    const hash = modelId.indexOf('#');
    if (hash > 0 && hash < modelId.length - 1) {
      const base = this.models.get(modelId.slice(0, hash));
      const variant = base?.variants?.find((v) => v.id === modelId.slice(hash + 1));
      if (base && variant) return { base, variant };
    }
    return null;
  }

  /** Variant sibling entries advertised by /v1/models (shadowed ids excluded). */
  public getVariantExposures(): { id: string; base: ModelRegistration; variant: ModelVariant }[] {
    const out: { id: string; base: ModelRegistration; variant: ModelVariant }[] = [];
    for (const [id, ref] of this.variantIndex) {
      const base = this.models.get(ref.baseId);
      if (!base) continue;
      if (this.combos.has(id)) continue;
      out.push({ id, base, variant: ref.variant });
    }
    return out;
  }

  // ─── Custom model combos ────────────────────────────────────────────────

  /**
   * (Re)register combo definitions — used at boot, for hot-apply on console
   * config saves, and by the lazy maybeRefreshMembers safety net. A section
   * byte-identical to the last applied one is a no-op (keeps round-robin
   * cursors, avoids repeat skip warnings): skip outcomes depend only on the
   * section plus the monotonically grown model map, and every read path
   * re-checks model shadowing live, so skipping loses nothing.
   */
  public applyCombos(combos?: ComboConfig[]): void {
    const fingerprint = JSON.stringify(combos ?? null);
    if (fingerprint === this.combosFingerprint) return;
    this.combosFingerprint = fingerprint;
    this.combos.clear();
    this.comboRr.reset();
    for (const combo of combos || []) {
      if (!combo?.id || !Array.isArray(combo.models) || combo.models.length === 0) continue;
      if (RESERVED_IDS.has(combo.id)) {
        console.warn(`[Registry] Combo id '${combo.id}' is a reserved virtual model name — combo ignored.`);
        continue;
      }
      if (this.models.has(combo.id)) {
        console.warn(`[Registry] Combo id '${combo.id}' collides with a registered model id — combo ignored.`);
        continue;
      }
      this.combos.set(combo.id, combo);
    }
  }

  public isCombo(modelId: string): boolean {
    return this.combos.has(modelId);
  }

  public getCombos(): ComboConfig[] {
    // Disabled combos stay registered (so the request path can reject them by
    // id) but never surface in catalogs — clients cannot select what the
    // gateway will not serve.
    // A model registered AFTER a combo (setDefaultTierModel / console flows)
    // shadows the combo id — exclude those from exposure so /v1/models never
    // lists a duplicate id that cannot route.
    return Array.from(this.combos.values()).filter(c => c.disabled !== true && !this.models.has(c.id));
  }

  /** True when the combo is registered but operator-disabled. */
  public isComboDisabled(modelId: string): boolean {
    return this.combos.get(modelId)?.disabled === true;
  }

  /** Normalize a member entry (bare string | {id, weight}) to {id, weight>=1}. */
  private comboMemberRef(entry: string | ComboModelRef): { id: string; weight: number } {
    if (typeof entry === 'string') return { id: entry, weight: 1 };
    return { id: entry.id, weight: normalizeMemberWeight(entry.weight) };
  }

  /**
   * Resolve a combo to its registered member models in config order.
   * Unregistered ids are dropped and duplicates collapse to the first
   * occurrence — resolved per call so late registrations join naturally.
   */
  public resolveCombo(comboId: string): ModelRegistration[] {
    const combo = this.combos.get(comboId);
    if (!combo) return [];
    const seen = new Set<string>();
    const members: ModelRegistration[] = [];
    for (const entry of combo.models) {
      const ref = this.comboMemberRef(entry);
      if (seen.has(ref.id)) continue;
      const model = this.models.get(ref.id);
      if (model) {
        members.push(model);
        seen.add(ref.id);
      }
    }
    return members;
  }

  /**
   * Combo primary pick, mirroring the tier selection strategies exactly:
   * - priority (default): first healthy member in config order
   * - weighted_round_robin: smooth WEIGHTED round-robin — weight = the member
   *   entry's weight (default 1)
   * - round_robin: plain sequential round-robin — equal turns, weights ignored
   * The same smooth round-robin core serves the tier pools; cursors are
   * combo-scoped (and strategy-scoped).
   * Falls back to the full member list when every member is tripped.
   *
   * An EMPTY member list is a caller bug (the combo either does not exist or
   * has no registered member) and throws — the same contract as the rotation
   * core. Callers check `resolveCombo(...)` first; `undefined` from the old
   * `members[0]` return was never part of this signature.
   */
  public pickComboLeader(
    comboId: string,
    members: ModelRegistration[],
    capabilityKey?: string,
  ): ModelRegistration {
    if (members.length === 0) {
      throw new Error(`pickComboLeader: combo '${comboId}' has no resolved members`);
    }
    // Single-member combos still go through the rotation core on rotation
    // strategies so a shrunk pool resets its cursor (same rule as the tiers).
    const strategy = normalizeSelectionStrategy(this.combos.get(comboId)?.selection);
    // Decision 6 aggregate (same rule as the tier pools): a member whose every
    // credential is out must not lead a combo.
    const healthy = members.filter((m) => this.modelAvailable(m).available);
    const pool = healthy.length > 0 ? healthy : members;
    const weights = new Map<string, number>();
    for (const entry of this.combos.get(comboId)?.models || []) {
      const ref = this.comboMemberRef(entry);
      if (!weights.has(ref.id)) weights.set(ref.id, ref.weight);
    }

    if (strategy === 'priority') return pool[0];
    const weightOf =
      strategy === 'weighted_round_robin' ? (m: ModelRegistration) => weights.get(m.id) ?? 1 : () => 1;
    const capSuffix = capabilityKey ? `:cap=${capabilityKey}` : '';
    return this.comboRr.pick(`${comboId}:${strategy}${capSuffix}`, pool, (m) => m.id, weightOf);
  }

  /**
   * Introspection for the console resolve a tier's effective
   * candidate pool from the member lists + the global denylist. A PURE
   * projection over (model id × tiers.members) — `policiesOverride` carries
   * freshly-edited form state for previews without committing; runtime
   * callers omit it and get the construction-time snapshot. Pool order =
   * rule weight (desc) then member-list order; entries carry the claiming
   * rule's weight (default 1). `'unclassified'` is the diagnostic fourth state:
   * models claimed by NO tier (it is never hidden by the denylist — the
   * console's membership table lists it under the "unassigned" filter, where a
   * tick assigns it by hand). A model is in this view exactly when its home
   * tier is undefined.
   */
  public resolveTierPool(
    tier: PoolMembership,
    policiesOverride?: TiersConfig,
  ): {
    pool: { model: ModelRegistration; weight: number }[];
    excluded: { id: string; reason: string }[];
  } {
    const policies = policiesOverride ?? this.tierPolicies;
    // Preview (override) re-derives from the DRAFT; the committed view reads
    // exactly what reclassifyTiers last committed.
    const members = policiesOverride ? this.expandedMemberRules(policiesOverride).tiers : this.committedMembers;
    if (tier === 'unclassified') {
      const pool: { model: ModelRegistration; weight: number }[] = [];
      for (const m of this.models.values()) {
        if (!m.autoTier) {
          // Hand-configured model: unclaimed exactly when registered so.
          if (m.tier === undefined) pool.push({ model: m, weight: 1 });
          continue;
        }
        if (claimModel(m.id, members) === 'unclassified') pool.push({ model: m, weight: 1 });
      }
      return { pool, excluded: [] };
    }
    const pool: { model: ModelRegistration; weight: number }[] = [];
    const excluded: { id: string; reason: string }[] = [];
    for (const entry of this.buildTierPoolEntries(tier, members)) {
      const reason = this.policyRejectionReason(policies, entry.model);
      if (reason) excluded.push({ id: entry.model.id, reason });
      else pool.push({ model: entry.model, weight: entry.weight });
    }
    return { pool, excluded };
  }

  public compactionEndpointFingerprint(model: ModelRegistration): string | undefined {
    const endpoint = this.providers.get(model.provider)?.dialBaseFor?.(model);
    return endpoint ? createHash('sha256').update(endpoint).digest('hex') : undefined;
  }

  public compactionCredentialFingerprint(provider: string, prefix?: string): string | undefined {
    const key = prefix
      ? this.getCredentialChain(provider)?.find(entry => entry.keyHashPrefix === prefix)?.key
      : this.providerConfigs.get(provider)?.apiKey;
    return key ? createHash('sha256').update(key).digest('hex') : undefined;
  }

  /**
   * Outbound egress the CORE transport will take for `model`, resolved from
   * the same `resolveEgress` the executors dial with (ADR-0018 / ADR-0022).
   * Call this IMMEDIATELY before `execute()` and keep the value with the
   * attempt: the proxy config hot-applies, so a read after a long stream can
   * describe a different dial.
   *
   * `undefined` = UNKNOWN, never direct: nothing was dialed (mock mode), the
   * transport does not report its dial base (plugin-owned executors), OR the
   * operator demanded the proxy and there was no endpoint to dial
   * (`no-endpoint`). That last case `proxiedFetch` REFUSES — no socket is
   * opened — so claiming `direct` would put a "goes direct" stamp on a request
   * that never left the machine. The connectivity probe reports UNKNOWN for it
   * for the same reason; this keeps the two honest about one verdict. The
   * verdict's `origin` is already redacted, so no credential can ride a trace.
   */
  public egressFor(model: ModelRegistration): AttemptEgress | undefined {
    if (this.mockMode) return undefined;
    const base = this.providers.get(model.provider)?.dialBaseFor?.(model);
    if (!base) return undefined;
    const verdict = resolveEgress(base, { provider: model.provider, model: model.id });
    if (verdict.mode === 'proxy') return { mode: 'proxy', origin: verdict.origin };
    // A refused dial (no-endpoint) took NO egress — stamp UNKNOWN, not direct.
    if (verdict.reason === 'no-endpoint') return undefined;
    return { mode: 'direct', reason: verdict.reason };
  }

  /**
   * Central credential resolution for one execution. A registered chain always
   * resolves to a REAL `CallCredential` (single-credential chains included);
   * `undefined` is reserved for the chain-less baked-key path. All-disabled /
   * all-suspect chains refuse with a breaker-exempt admission error.
   */
  private resolveExecutionCredential(
    model: ModelRegistration,
    credentialKeyHashPrefix?: string,
    sessionSeed = 'registry-default'
  ): CallCredential | undefined {
    const chain = this.credentialChains.get(model.provider);
    if (credentialKeyHashPrefix !== undefined) {
      const credential = chain?.find((entry) => entry.keyHashPrefix === credentialKeyHashPrefix);
      if (!credential) {
        throw new Error(`Unknown credential selector '${credentialKeyHashPrefix}' for provider '${model.provider}'`);
      }
      return credential;
    }
    if (!chain || chain.length === 0) return undefined;
    const selection = selectCredential(undefined, model, chain, this.circuitBreakerManager, {
      sessionId: sessionSeed,
      spreadCapped: (prefix) =>
        !getRateLimiter().peek(credentialSubject(model.provider, prefix)).allowed ||
        !getRateLimiter().peek(credentialModelSubject(model.provider, prefix, model.id)).allowed,
    });
    if (selection.credential) return selection.credential;
    if (selection.reason === 'all-disabled') {
      throw this.admissionRefusal(
        model,
        `Every credential of provider '${model.provider}' is DISABLED — no credential admits model '${model.id}'.`
      );
    }
    // 'all-unhealthy': keep the default chain-order last resort, but never a
    // DISABLED/SUSPECT credential. Open/half-open quota is gate-decided by the
    // caller (judge admission consumes canExecuteScoped; direct execute only
    // applies the non-consuming hard defense below).
    const fallback = chain.find(
      (c) =>
        !this.circuitBreakerManager.isDisabled(model.id, c.keyHashPrefix) &&
        !this.circuitBreakerManager.isSuspect(model.id, c.keyHashPrefix)
    );
    if (!fallback) {
      throw this.admissionRefusal(
        model,
        `Every credential of provider '${model.provider}' is DISABLED or SUSPECT — no credential admits model '${model.id}'.`
      );
    }
    return fallback;
  }

  private admissionRefusal(model: ModelRegistration, message: string): UpstreamError {
    const err = new UpstreamError({
      message,
      status: 503,
      provider: model.provider,
      modelId: model.id,
    });
    (err as { breakerExempt?: boolean }).breakerExempt = true;
    return err;
  }

  private assertCredentialAdmissible(model: ModelRegistration, keyHashPrefix?: string): void {
    const prefix = keyHashPrefix ?? '';
    if (this.circuitBreakerManager.isDisabled(model.id, prefix)) {
      throw this.admissionRefusal(
        model,
        `Credential '${prefix}' is DISABLED for model '${model.id}' (operator takedown).`
      );
    }
    if (this.circuitBreakerManager.isSuspect(model.id, prefix)) {
      throw this.admissionRefusal(
        model,
        `Credential '${prefix}' is SUSPECT for model '${model.id}' (confirmed-bad credential).`
      );
    }
  }

  /**
   * Shared admission for non-orchestrator callers (routing judge / decision
   * surface): central credential selection, non-consuming DISABLED/SUSPECT
   * defense, then ONE consuming breaker gate. Throws a breaker-exempt
   * admission refusal before any provider call when the gate denies.
   */
  public admitExecution(
    model: ModelRegistration,
    sessionSeed = 'registry-default'
  ): { credential?: CallCredential; keyHashPrefix?: string } {
    const credential = this.resolveExecutionCredential(model, undefined, sessionSeed);
    const keyHashPrefix = credential?.keyHashPrefix;
    this.assertCredentialAdmissible(model, keyHashPrefix);
    const gate = this.circuitBreakerManager.canExecuteScoped(model.id, keyHashPrefix);
    if (!gate.allowed) {
      throw this.admissionRefusal(
        model,
        gate.reason ??
          `Model '${model.id}' is unavailable (${gate.deniedBy ?? 'breaker'}${gate.reasonCode ? `: ${gate.reasonCode}` : ''}).`
      );
    }
    return { credential, keyHashPrefix };
  }
  public async execute(
    request: CanonicalRequest,
    model: ModelRegistration,
    upstreamEventContext?: UpstreamEventContext,
    credentialKeyHashPrefix?: string,
    relay?: StreamRelay,
    /** Resolved OCR conversation id. Not a capture field. */
    sessionId?: string,
    /** Inbound client surface protocol — prefer-native dial (ADR-0033). */
    inboundWire?: string,
    /** Client abort signal (client disconnect → cancel upstream). */
    signal?: AbortSignal,
  ): Promise<CanonicalResponse> {
    // Final chokepoint for the candidate's declared output cap: every dial —
    // orchestrator candidates, SystemOne decisions, direct callers — passes
    // through here, and running it before the SystemOne compaction budget
    // keeps the reserve derived from the clamped ask.
    request = clampMaxOutputTokens(request, model.maxOutputTokens).request;
    // After native-chain attach (orchestrator) and before any wire encode:
    // a later turn that reused an answered call id still pairs, but a strict
    // upstream rejects the duplicate. First occurrence keeps its id.
    const uniqued = uniquifyToolCallIds(request.input ?? []);
    if (uniqued.reminted > 0) {
      request = { ...request, input: uniqued.input };
    }
    if (this.mockMode) {
      relay?.onTransport?.('buffered');
      return this.mockExecute(request, model);
    }
    const provider = this.providers.get(model.provider);
    if (!provider) throw new Error(`Provider '${model.provider}' not found for model '${model.id}'`);
    const dialWire = pickDialWire(model.protocols ?? (model.wire ? [model.wire] : undefined), inboundWire, request, model);
    if (inboundWire === 'systemone' && usesGatewayContextBudget(request, dialWire)) {
      request = await compactCrossProtocolContext(request, crossProtocolContextBudget(request, model),
        this.config.compression, model.upstreamModel, dialWire);
    }
    const dialModel: ModelRegistration =
      dialWire === model.wire ? model : { ...model, wire: dialWire };
    const chain = this.credentialChains.get(model.provider);
    const credential = this.resolveExecutionCredential(model, credentialKeyHashPrefix, sessionId ?? 'registry-default');
    this.assertCredentialAdmissible(model, credential?.keyHashPrefix);
    const prefixUsed = credential?.keyHashPrefix ?? chain?.[0]?.keyHashPrefix;
    const origin = dialWire === 'openai-responses' ? {
      model: model.id, provider: model.provider, upstreamModel: model.upstreamModel,
      endpointFingerprint: this.compactionEndpointFingerprint(dialModel),
      credentialFingerprint: this.compactionCredentialFingerprint(model.provider, prefixUsed),
      credentialPrefix: prefixUsed,
    } : undefined;
    const expected = request.responsesCompactionOrigin;
    if (expected && (!origin || origin.model !== expected.model || origin.provider !== expected.provider ||
      origin.upstreamModel !== expected.upstreamModel || origin.credentialPrefix !== expected.credentialPrefix ||
      (expected.endpointFingerprint !== undefined && origin.endpointFingerprint !== expected.endpointFingerprint) ||
      (expected.credentialFingerprint !== undefined && origin.credentialFingerprint !== expected.credentialFingerprint))) {
      throw new IrUnsupportedError('compaction_origin', 'Encrypted compaction state requires its original Responses deployment and credential.', dialWire);
    }
    try {
      const recovery = toolMarkupRecoveryFor(request, dialModel, this.providerConfigs.get(model.provider));
      if (relay) {
        const bufferedCompaction = request.responsesCompact || request.input.some(isCompactionTrigger);
        const streams = !bufferedCompaction && (provider.supportsStreaming
          ? provider.supportsStreaming(dialModel)
          : typeof provider.createStream === 'function');
        if (streams) {
          const accumulate = createEventAccumulator();
          const scanner = recovery ? null : createToolMarkupScanner();
          const rewrite = recovery ? createToolMarkupStreamRecovery(request) : null;
          relay.onTransport?.('sse');
          const stream = await provider.createStream!(request, dialModel, upstreamEventContext, credential, sessionId, signal);
          // The executor's own dial merges `signal` into its fetch controller, so a
          // mid-stream client abort tears down the upstream connection (the
          // API-level cancel that stops provider-side generation). The loop below
          // is the transport-independent second line of defense for providers that
          // ignore the signal: it throws ClientAbortedError the moment an event
          // surfaces after the abort, instead of draining a dead client's turn to
          // completion. The throw deliberately precedes the accounting path — an
          // interrupted upstream produces NO usage (ADR-0057 §5's zero-accounting
          // invariant), so accumulated-but-unsettled usage is discarded, never
          // partially reported. A stream whose iterator ends NORMALLY completed
          // upstream and settles its usage — no post-loop abort re-check exists to
          // take a finished stream away from that accounting.
          for await (const event of stream) {
            const outgoing = rewrite ? rewrite.push(event) : [event];
            if (scanner && event.type === 'response.output_text.delta') scanner.push(event.text);
            for (const item of outgoing) {
              accumulate.push(item);
              await relay.onChunk(item);
            }
            if (signal?.aborted) throw new ClientAbortedError();
          }
          for (const item of rewrite?.finish() ?? []) {
            accumulate.push(item);
            await relay.onChunk(item);
          }
          const accumulated = accumulate.finish();
          const finished = rewrite ? rewrite.finishResponse(accumulated) : accumulated;
          reportToolMarkupLeak(rewrite ? finished.toolMarkupLeak ?? null : scanner!.leak(), dialModel);
          return origin ? { ...finished, responsesCompactionOrigin: origin } : finished;
        }
        relay.onTransport?.('buffered');
      }
      const buffered = await provider.createCompletion(request, dialModel, upstreamEventContext, credential, sessionId, signal);
      const finished = recovery ? recoverToolMarkupInResponse(buffered, request) : buffered;
      const leak = recovery ? finished.toolMarkupLeak ?? null : detectToolMarkupLeak(finished);
      if (leak) reportToolMarkupLeak(leak, dialModel);
      const result = leak ? { ...finished, toolMarkupLeak: leak } : finished;
      return origin ? { ...result, responsesCompactionOrigin: origin } : result;
    } catch (err) {
      const used = credential ?? chain?.[0];
      if (used && err && (typeof err === 'object' || typeof err === 'function')) {
        (err as { usedCredentialKeyHashPrefix?: string }).usedCredentialKeyHashPrefix = used.keyHashPrefix;
      }
      // Layer model + declared protocols onto IR refusals so the client sees
      // which dial was incompatible — not only the bare protocol id.
      if (err instanceof IrUnsupportedError) {
        throw withDialContext(err, {
          modelId: dialModel.id,
          dialWire: dialWire,
          protocols: dialModel.protocols ?? (dialModel.wire ? [dialModel.wire] : undefined),
        });
      }
      throw err;
    }
  }

  private async mockExecute(
    request: CanonicalRequest,
    model: ModelRegistration,
  ): Promise<CanonicalResponse> {
    const controls = request as CanonicalRequest & Record<string, any>;
    if (controls.__simulate_error_model__ === model.id || controls.__simulate_error_all__) {
      let shouldThrow = true;
      if (typeof controls.__simulate_fail_times__ === 'number') {
        shouldThrow = controls.__simulate_fail_times__-- > 0;
      }
      if (shouldThrow) {
        const status = controls.__simulate_status__ || 503;
        const message = controls.__simulate_message__ || `Simulated error for model ${model.id} (Status ${status})`;
        throw new UpstreamError({
          message,
          status,
          errorBody: JSON.stringify({ error: { message, code: controls.__simulate_code__ } }),
          provider: model.provider,
          modelId: model.id,
          retryAfterSeconds: controls.__simulate_retry_after__,
        });
      }
    }
    // Opt-in dev controls for realistic mock conversations:
    // __simulate_content__ / __simulate_reasoning__ / __simulate_tool_calls__
    // shape the reply, and __simulate_usage__ derives usage from the request
    // bytes. Defaults without these controls stay unchanged.
    const reasoningText = typeof controls.__simulate_reasoning__ === 'string' && controls.__simulate_reasoning__.length > 0
      ? controls.__simulate_reasoning__
      : undefined;
    const simulatedToolCalls: { id: string; name: string; arguments: string }[] = [];
    if (Array.isArray(controls.__simulate_tool_calls__)) {
      for (const raw of controls.__simulate_tool_calls__) {
        if (!raw || typeof raw !== 'object') continue;
        const call = raw as { id?: unknown; name?: unknown; arguments?: unknown };
        if (typeof call.id !== 'string' || typeof call.name !== 'string') continue;
        simulatedToolCalls.push({
          id: call.id,
          name: call.name,
          arguments: typeof call.arguments === 'string' ? call.arguments : JSON.stringify(call.arguments ?? {}),
        });
      }
    }
    const hasContentOverride = typeof controls.__simulate_content__ === 'string';
    const format = request.text?.format?.type;
    const isJsonRequested = format === 'json_object' || format === 'json_schema' || /json/i.test(JSON.stringify(request.input));
    let content = `This is a standard mock response from ${model.id}`;
    if (hasContentOverride) {
      content = controls.__simulate_content__;
    } else if (simulatedToolCalls.length > 0) {
      content = '';
    } else if (isJsonRequested) {
      content = model.tier === 'lite' && controls.__simulate_malformed__
        ? '{ "name": "sample", "invalid_json_trailing": '
        : JSON.stringify({
          status: 'success', tier: model.tier, model: model.id,
          data: { title: 'Mock Structured Output', category: 'test' },
        });
    }
    const output: OutputItem[] = [];
    if (reasoningText) output.push({ type: 'reasoning', text: reasoningText });
    if (content) output.push({ type: 'message', role: 'assistant', content: [{ type: 'text', text: content }] });
    for (const call of simulatedToolCalls) {
      output.push({ type: 'tool_call', id: call.id, callId: call.id, name: call.name, arguments: call.arguments });
    }
    let usage = { inputTokens: 150, outputTokens: 80, totalTokens: 230, cachedInputTokens: 50 };
    if (controls.__simulate_usage__ === true) {
      const inputTokens = Math.max(1, estimateInputTokens(request));
      const outputBytes = Buffer.byteLength(
        [reasoningText ?? '', content, ...simulatedToolCalls.map((call) => `${call.name}:${call.arguments}`)].join('\n'),
        'utf8',
      );
      const outputTokens = Math.max(1, Math.ceil(outputBytes / PROMPT_BYTES_PER_TOKEN));
      const cachedInputTokens = Math.min(inputTokens, Math.floor(inputTokens * 0.35));
      usage = { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens, cachedInputTokens };
    }
    return {
      id: `mock-chatcmpl-${Date.now()}`,
      createdAt: Math.floor(Date.now() / 1000),
      model: model.id,
      status: 'completed',
      reason: simulatedToolCalls.length > 0 ? 'tool_calls' : 'stop',
      output,
      usage,
    };
  }
}
