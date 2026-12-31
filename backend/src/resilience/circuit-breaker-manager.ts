import {
  CircuitBreaker,
  DEFAULT_CIRCUIT_BREAKER_CONFIG,
  resolveBreakerRules,
} from './circuit-breaker.js';
import { BreakerStateStore } from './breaker-state.js';
import { CredentialStateStore, defaultCredentialStateStore } from './credential-state.js';
import {
  AutomaticTrippingStatus,
  BreakerReasonCode,
  BreakerRulesStatus,
  BreakerScopeOverride,
  BreakerStateFile,
  CircuitBreakerConfig,
  CircuitBreakerSnapshot,
  CircuitBreakerState,
  ErrorDiagnosis,
  FailureAttribution,
  ResolvedBreakerRules,
  RetryConfig,
  ThrottleObservationRecord,
  TripScope,
} from './types.js';
import { ModelRegistration } from '../config/types.js';
import { ReasonParams } from '../types/router.js';
import type { TierLevel } from '../types/router.js';
import { recordQuotaEvent } from '../quota/events.js';

export interface CircuitBreakerSummary {
  object: 'circuit_breaker_summary';
  total: number;
  healthy: number;
  tripped: number;
  halfOpen: number;
  breakers: CircuitBreakerSnapshot[];
}

// Manual trip defaults: 1h unless a duration is provided; hard-clamped to 7d
export const MANUAL_TRIP_DEFAULT_COOLDOWN_MS = 60 * 60 * 1000;
export const MANUAL_TRIP_MAX_COOLDOWN_MS = 7 * 24 * 3600 * 1000;

export interface ManualTripOptions {
  reason?: string;
  cooldownMs?: number;
}

/** Where a scoped manual action points. Unused fields depend on the scope. */
export interface ScopeTarget {
  modelId?: string;
  keyHashPrefix?: string;
  providerId?: string;
  /** The provider's full credential chain — widens a model-scope manual trip
   *  to every chain tuple (operator takedown must take the model OUT, not just
   *  the sentinel tuple). */
  chainPrefixes?: readonly string[];
}

/** Gate verdict of a (model, credential) breaker — same shape as `canExecute`. */
export interface BreakerGate {
  allowed: boolean;
  reason?: string;
  state: CircuitBreakerState;
  /** Structured reason the gate refused (last-resort policy keys off this). */
  deniedBy?: 'disabled' | 'suspect' | 'open' | 'half_open_quota';
  reasonCode?: BreakerReasonCode;
}

export interface TripResult {
  tripped: boolean;
  /** Breakers taken down — 0 means the target did not exist (caller returns 400). */
  affected: number;
  message: string;
}

/** Aggregate availability of one model, with the credentials that are out of it. */
export interface ModelAvailability {
  available: boolean;
  /** Candidate prefixes that cannot serve: tuple OPEN/unavailable, or credential SUSPECT. */
  openPrefixes: string[];
}

/**
 * Model-level CAPABILITY view used by session-pin eviction — derived purely
 * from the (model × credential) tuple breakers; there is NO model-level state
 * machine behind it. `CLOSED / HALF_OPEN / OPEN` are `CircuitBreaker` states
 * (component layer); a model aggregates many tuples, so its view reads in
 * capability terms (the plain health dual `available`/`unavailable`, refined
 * by the middle state `recovering` the boolean cannot express):
 *   'available'   — some credential can serve right now;
 *   'recovering'  — nothing can serve yet, but a tuple is mid-trial: one
 *                   successful probe closes it;
 *   'unavailable' — nothing can serve and no trial is in flight: every tuple
 *                   hard-OPEN / DISABLED / SUSPECT (cooldown expiry or an
 *                   operator action is the only way back).
 * Built from breaker STATES (non-consuming, `viewState()` below), never the
 * peek verdict: a busy canary makes the peek read unavailable, and evicting
 * on that would burn the session's KV cache one probe before recovery — and
 * recovery never pulls traffic switch-back. Shadow mode folds the same way
 * the `verdict()` contract does: an automatic trip under shadow still SERVES,
 * so it never reads out; MANUAL trips are operator intent and stay verbatim.
 */
export type ModelHealthView = 'available' | 'recovering' | 'unavailable';

/**
 * The atomic breaker unit: one (model × credential) tuple.
 * `keyHashPrefix === ''` is the SENTINEL for the chain-less credential (the
 * config-baked key of a provider with no credential chain) — every legacy
 * model-level path degenerates to that one tuple, byte-for-byte.
 */
interface ModelCredentialRecord {
  modelId: string;
  keyHashPrefix: string;
  provider: string;
  breaker: CircuitBreaker;
  /** Blast-radius label of the last scoped trip/failure delivered here ('model_credential' | 'provider_credential' | 'model' | 'provider'). */
  lastScope?: TripScope;
}

/**
 * The rule-gate's per-diagnosis decision (resolved ONCE by the manager gate,
 * applied to every target breaker): drop the class, hard-trip with a final
 * duration, count an adjusted copy, or pass the diagnosis through untouched.
 */
type BreakerFailureDispatch =
  | { kind: 'drop' }
  | { kind: 'hard'; cooldownMs: number }
  | { kind: 'count'; diagnosis: ErrorDiagnosis }
  | { kind: 'as-is' };

function modelCredentialKey(modelId: string, keyHashPrefix: string): string {
  return `${modelId}::${keyHashPrefix}`;
}

/** Worst-state fold order for derived model views. */
const STATE_SEVERITY: Record<CircuitBreakerState, number> = { CLOSED: 0, HALF_OPEN: 1, OPEN: 2 };

/**
 * Circuit breaker registry over (model × credential) tuple breakers — the
 * ONLY state machines. Every wider granularity is a fan-out WRITE over tuples
 * plus a scope label the tuple keeps for display:
 *
 *   scope 'model_credential' -> this one tuple (provider + modelId + credential)
 *   scope 'provider_credential' -> every tuple of (provider, credential) — the key, on
 *                               every model it can reach
 *   scope 'model'            -> every tuple of the modelId (the model endpoint is
 *                               what failed — key-independent)
 *   scope 'provider'         -> every tuple of every model of the provider (the
 *                               provider HOST is what failed — DNS / TCP / TLS,
 *                               key- AND model-independent)
 *
 * A provider whose chain has a single (or no) credential routes through the
 * sentinel tuple `keyHashPrefix === ''`: every model-level path
 * (no-prefix gate/success/failure) lands there, so chain-less providers keep
 * exactly one breaker with the historical semantics.
 *
 * With a `BreakerStateStore` attached (boot path only) the registry also has
 * an on-disk memory: cooldowns, backoff position and manual trips survive a
 * gateway restart. Without one it stays purely in-memory.
 */
export class CircuitBreakerManager {
  private tuples = new Map<string, ModelCredentialRecord>();
  // modelId -> provider, so provider-credential expansion and SUSPECT lookups can name the
  // credential owner even for tuples created lazily on a failure path.
  private modelProviders = new Map<string, string>();
  private modelTiers = new Map<string, TierLevel | undefined>();
  /**
   * Recent plain (model_credential-scoped) 429s per credential: `provider\u0000prefix` → at
   * most one entry per model that throttled inside the escalation window.
   * Consumed by the escalation trip itself (one burst buys exactly one
   * provider-credential trip), cleared by resets/config changes/chain
   * changes, and persisted in the v3 state file so a restart does not erase
   * the observation window.
   */
  private throttleObservations = new Map<string, { modelId: string; atMs: number }[]>();
  /** Registered credential chain per provider ('unknown' until the registry reports one). */
  private chainPrefixes = new Map<string, readonly string[]>();
  /** Effective rulesets for providers carrying sparse `rules.byProvider` overrides. */
  private providerRules = new Map<string, ResolvedBreakerRules>();
  private config: CircuitBreakerConfig;
  private retryConfig?: RetryConfig;
  /**
   * The effective ruleset, resolved at construction and re-resolved on every
   * `applyConfig` (spec invariant 5/6: startup resolution + hot-apply; every
   * breaker receives the swap via its own `applyConfig`). The manager gate
   * consults it for EVERY failure decision, so the rule toggles hold for both
   * the orchestrator and the ActiveHealthProber — the prober classifies WITHOUT
   * circuit config, which is exactly why the gating lives here and never in
   * the classifier (invariant 1).
   */
  private rules: ResolvedBreakerRules;
  private nowFn: () => number;
  private credentialState: CredentialStateStore;
  // optional on-disk breaker memory.
  // Undefined = pure in-memory (every test harness and any registry the boot
  // path never attaches a store to).
  private stateStore: BreakerStateStore | undefined;

  constructor(
    config?: CircuitBreakerConfig,
    nowFn: () => number = Date.now,
    credentialState?: CredentialStateStore,
    // Only consulted for trip.rateLimit.hardTripAboveMs's default
    // (retry.inplace.maxRateLimitWaitMs); the breaker side never rewrites the
    // retry-side in-place-retry decision.
    retryConfig?: RetryConfig
  ) {
    this.config = config || {};
    this.retryConfig = retryConfig;
    this.rules = resolveBreakerRules(this.config, retryConfig);
    this.resolveRuleSets();
    this.nowFn = nowFn;
    this.credentialState = credentialState ?? defaultCredentialStateStore();
  }

  /** Resolve the global ruleset and every per-provider override in one pass. */
  private resolveRuleSets(): void {
    this.rules = resolveBreakerRules(this.config, this.retryConfig);
    this.providerRules.clear();
    const byProvider = this.config.rules?.byProvider;
    if (byProvider) {
      for (const providerId of Object.keys(byProvider)) {
        this.providerRules.set(providerId, resolveBreakerRules(this.config, this.retryConfig, providerId));
      }
    }
  }

  /** Effective ruleset for a provider; providers without an override inherit the global rules. */
  private rulesForProvider(providerId?: string): ResolvedBreakerRules {
    if (!providerId || providerId === 'unknown') return this.rules;
    return this.providerRules.get(providerId) ?? this.rules;
  }

  /**
   * Hot-apply a new circuitBreaker config (spec invariant 6, hot-apply):
   * re-resolve the effective ruleset, swap it into the gate, and push config
   * + the new rules into every live tuple breaker. Breaker STATE is never
   * touched by the swap — the new rules govern from the next decision point —
   * except the invariant-2 reconciliation below. `retryConfig` is consulted
   * only for `hardTripAboveMs`'s default, exactly like boot. Deliberately NOT
   * hot-applied here: `persistence.debounceMs` (the BreakerStateStore binds
   * its debounce at construction, boot path).
   */
  public applyConfig(config?: CircuitBreakerConfig, retryConfig?: RetryConfig): void {
    this.config = config || {};
    if (retryConfig !== undefined) this.retryConfig = retryConfig;
    this.resolveRuleSets();
    // Escalation evidence spans distinct models on one credential; a rules or
    // shadow change invalidates the window rather than carrying stale policy.
    this.throttleObservations.clear();
    // Invariant-2 reconciliation, the live twin of restoreState()'s startup
    // filter (a restart is no longer the only apply point): an OPEN breaker
    // whose reasonCode belongs to a rule this save disables is reset NOW —
    // otherwise the block nobody asked for would outlive the toggle.
    // breaker.canary / breaker.manual never reconcile (same predicate as
    // restore). Read via toRecord(), NOT getSnapshot(): the read must not
    // transition the machine, so an expired OPEN reconciles exactly like its
    // restored twin instead of slipping into HALF_OPEN first.
    let changed = false;
    for (const tuple of this.tuples.values()) {
      const rules = this.rulesForProvider(tuple.provider);
      tuple.breaker.applyConfig(this.config, rules);
      const disabled = CircuitBreakerManager.disabledTripReasonCodes(rules);
      const rec = tuple.breaker.toRecord();
      if (rec.state === 'OPEN' && rec.reasonCode !== undefined && disabled.has(rec.reasonCode)) {
        tuple.breaker.reset();
        changed = true;
      }
    }
    if (changed) this.schedulePersist();
  }

  /** Registry bookkeeping only — tuple breakers are created lazily on first evidence. */
  public registerModel(model: ModelRegistration): void {
    this.modelProviders.set(model.id, model.provider);
    this.modelTiers.set(model.id, model.tier);
  }

  /**
   * Report the provider's current credential chain so ghost prefixes are
   * pruned at runtime and filtered on restore. A legacy `''` sentinel tuple is
   * migrated to the sole real prefix when the chain now has exactly one
   * credential; chain-less providers keep `''`.
   */
  public registerCredentialChain(providerId: string, prefixes?: readonly string[]): void {
    if (!providerId || providerId === 'unknown') return;
    const next = Array.from(new Set((prefixes ?? []).filter((p): p is string => typeof p === 'string')));
    const prev = this.chainPrefixes.get(providerId);
    this.chainPrefixes.set(providerId, next);
    if (prev && prev.length === next.length && prev.every((p, i) => p === next[i])) return;
    // An EMPTY chain is the transient "no stored credentials right now" state:
    // the provider keeps serving on its baked key and the same prefixes can
    // return (a reconnect), so its persisted cooldown / manual-trip memory is
    // kept, not pruned. Only a non-empty chain prunes ghost prefixes; a
    // provider that leaves the pool drops its state via dropProviderState.
    if (next.length === 0) return;
    const allowed = new Set(next);
    const migrateSentinel = next.length === 1;
    const targetPrefix = migrateSentinel ? next[0]! : '';
    let changed = false;
    for (const [key, tuple] of Array.from(this.tuples)) {
      if (tuple.provider !== providerId || allowed.has(tuple.keyHashPrefix)) continue;
      if (tuple.keyHashPrefix === '' && migrateSentinel) {
        this.tuples.delete(key);
        const targetKey = modelCredentialKey(tuple.modelId, targetPrefix);
        if (!this.tuples.has(targetKey)) {
          tuple.keyHashPrefix = targetPrefix;
          this.tuples.set(targetKey, tuple);
        }
      } else {
        this.tuples.delete(key);
      }
      changed = true;
    }
    const obsPrefix = `${providerId}\u0000`;
    for (const [key, list] of Array.from(this.throttleObservations)) {
      if (!key.startsWith(obsPrefix)) continue;
      const prefix = key.slice(obsPrefix.length);
      if (allowed.has(prefix)) continue;
      this.throttleObservations.delete(key);
      if (prefix === '' && migrateSentinel) {
        const newKey = `${providerId}\u0000${targetPrefix}`;
        const existing = this.throttleObservations.get(newKey) ?? [];
        const byModel = new Map(existing.map((o) => [o.modelId, o] as const));
        for (const o of list) {
          const prior = byModel.get(o.modelId);
          if (!prior || o.atMs > prior.atMs) byModel.set(o.modelId, o);
        }
        this.throttleObservations.set(newKey, [...byModel.values()]);
      }
      changed = true;
    }
    if (changed) this.schedulePersist();
  }

  /**
   * Models this registry knows for a provider — the model set a provider-credential
   * trip covers (registerModel is called for every registered model).
   */
  private modelsOfProvider(providerId?: string): string[] {
    if (!providerId || providerId === 'unknown') return [];
    const out: string[] = [];
    for (const [id, provider] of this.modelProviders) {
      if (provider === providerId) out.push(id);
    }
    return out;
  }

  /**
   * Models a provider-credential trip of (provider, credential) covers: everything
   * registered for that provider, plus any model that already carries a tuple
   * for the credential (a tuple can outlive a provider re-index).
   */
  private providerCredentialModelIds(providerId: string, keyHashPrefix: string): string[] {
    const out = new Set<string>(this.modelsOfProvider(providerId));
    for (const tuple of this.tuples.values()) {
      if (tuple.keyHashPrefix === keyHashPrefix && tuple.provider === providerId) out.add(tuple.modelId);
    }
    return Array.from(out);
  }

  /**
   * Models a provider-wide trip covers: everything registered for the
   * provider, plus any model that already carries one of its tuples (same
   * ghost-coverage contract as providerCredentialModelIds).
   */
  private providerModelIds(providerId: string): string[] {
    const out = new Set<string>(this.modelsOfProvider(providerId));
    for (const tuple of this.tuples.values()) {
      if (tuple.provider === providerId) out.add(tuple.modelId);
    }
    return Array.from(out);
  }

  /** Tuple prefixes currently materialized for a model. */
  private tuplePrefixesOf(modelId: string): string[] {
    const out: string[] = [];
    for (const tuple of this.tuples.values()) {
      if (tuple.modelId === modelId) out.push(tuple.keyHashPrefix);
    }
    return out;
  }

  /**
   * The tuple set a model-scope failure/trip lands on: the caller's chain
   * prefixes when known (the orchestrator passes them, so a model-scope trip
   * covers credentials that never failed yet), else the materialized tuples,
   * else the sentinel '' tuple (chain-less). Every target is created on demand
   * so the fan-out is durable and visible in the matrix.
   */
  private modelTupleTargets(modelId: string, provider?: string, chainPrefixes?: readonly string[]): ModelCredentialRecord[] {
    const prefixes =
      chainPrefixes && chainPrefixes.length > 0
        ? Array.from(new Set(chainPrefixes))
        : this.tuplePrefixesOf(modelId);
    const effective = prefixes.length > 0 ? prefixes : [''];
    return effective.map((prefix) => this.getOrCreateTuple(modelId, prefix, provider));
  }

  /**
   * Tuple set for a MANUAL takedown (model/provider scope). Same fan-out as
   * the failure path, plus one guarantee: with no known credential chain the
   * sentinel tuple is always included — it is the chain-less execution path
   * that modelAvailability(model, []) reads. Without it, stray model-credential tuples
   * (e.g. from an earlier credential trip) would absorb the whole fan-out and
   * leave the model serving on its untouched sentinel. A known non-empty
   * chain covers exactly the chain tuples — the sentinel is never consulted
   * at runtime then, so no extra row is invented.
   */
  private manualTakedownTargets(modelId: string, provider?: string, chainPrefixes?: readonly string[]): ModelCredentialRecord[] {
    const targets = this.modelTupleTargets(modelId, provider, chainPrefixes);
    if (chainPrefixes && chainPrefixes.length > 0) return targets;
    if (targets.some((t) => t.keyHashPrefix === '')) return targets;
    return [...targets, this.getOrCreateTuple(modelId, '', provider)];
  }

  /** The model-credential breaker for (model, credential), or undefined if none exists. */
  public getModelCredentialBreaker(modelId: string, keyHashPrefix: string): CircuitBreaker | undefined {
    return this.tuples.get(modelCredentialKey(modelId, keyHashPrefix))?.breaker;
  }

  /**
   * Trial-call budget per model per prober cycle (Decision 6 reuses the
   * HALF_OPEN trial budget, so tuple fan-out cannot multiply background load).
   * = rules.recovery.halfOpen.maxProbes, defaulting to halfOpenMaxProbes.
   */
  public getProbeBudget(providerId?: string): number {
    return this.rulesForProvider(providerId).recovery.halfOpen.maxProbes;
  }

  private getOrCreateTuple(modelId: string, keyHashPrefix: string, provider?: string): ModelCredentialRecord {
    const key = modelCredentialKey(modelId, keyHashPrefix);
    let tuple = this.tuples.get(key);
    if (!tuple) {
      const owner = this.resolveProvider(modelId, provider);
      tuple = {
        modelId,
        keyHashPrefix,
        provider: owner,
        breaker: new CircuitBreaker(
          modelId,
          owner,
          this.modelTiers.get(modelId),
          this.config,
          this.nowFn,
          this.rulesForProvider(owner)
        ),
      };
      this.tuples.set(key, tuple);
    }
    return tuple;
  }

  /**
   * CONSUMING gate for the no-chain path: the sentinel '' tuple (the config
   * -baked key of a chain-less provider). Multi-credential traffic never goes
   * through here — `canExecuteScoped` with a real prefix is the gate.
   */
  public canExecute(modelId: string): BreakerGate {
    return this.evaluateGate(modelId, '');
  }

  /**
   * CONSUMING gate at the finest attributed scope — the ONE tuple (provider +
   * modelId + credential). No `keyHashPrefix` (chain-less provider) is exactly
   * `canExecute(modelId)` on the sentinel tuple. DISABLED and SUSPECT enforce
   * on both paths; a denied gate carries `deniedBy` so the orchestrator's
   * last-resort bypass can distinguish a cooling OPEN from operator refusal.
   */
  public canExecuteScoped(modelId: string, keyHashPrefix?: string): BreakerGate {
    return this.evaluateGate(modelId, keyHashPrefix ?? '');
  }

  private evaluateGate(modelId: string, keyHashPrefix: string): BreakerGate {
    if (this.isDisabled(modelId, keyHashPrefix)) {
      return {
        allowed: false,
        reason:
          `Credential '${keyHashPrefix}' is DISABLED for model '${modelId}' ` +
          '(operator takedown; re-enable to restore).',
        state: 'OPEN',
        deniedBy: 'disabled',
      };
    }
    if (this.isSuspect(modelId, keyHashPrefix)) {
      return {
        allowed: false,
        reason:
          `Credential '${keyHashPrefix}' is SUSPECT for model '${modelId}' ` +
          '(confirmed-bad credential; reconnect or clear to restore).',
        state: 'OPEN',
        deniedBy: 'suspect',
      };
    }
    const tuple = this.tuples.get(modelCredentialKey(modelId, keyHashPrefix));
    if (!tuple) {
      // No tuple state = never failed on this credential.
      return { allowed: true, state: 'CLOSED' };
    }
    const check = tuple.breaker.canExecute();
    if (check.transitioned) this.schedulePersist();
    const snap = tuple.breaker.getSnapshot();
    const gate: BreakerGate = { allowed: check.allowed, reason: check.reason, state: snap.state };
    if (!check.allowed) {
      gate.deniedBy = snap.state === 'HALF_OPEN' ? 'half_open_quota' : 'open';
      if (snap.reasonCode) gate.reasonCode = snap.reasonCode;
    }
    return gate;
  }

  /**
   * NON-CONSUMING availability check (peek) — safe for selection, filtering
   * and introspection; never takes a HALF_OPEN probe slot. A model is
   * available while ANY of its tuple breakers is peek-allowed (no tuples =
   * never failed anywhere = available). The consuming gate is
   * `canExecuteScoped()` at the execution site only.
   */
  public isAvailable(modelId: string): boolean {
    let sawAny = false;
    for (const tuple of this.tuples.values()) {
      if (tuple.modelId !== modelId) continue;
      sawAny = true;
      if (this.isDisabled(modelId, tuple.keyHashPrefix) || this.isSuspect(modelId, tuple.keyHashPrefix)) continue;
      if (tuple.breaker.peekExecute().allowed) return true;
    }
    if (!sawAny && (this.isDisabled(modelId, '') || this.isSuspect(modelId, ''))) return false;
    return !sawAny;
  }

  /**
   * The derived aggregate the pool builders read:
   * a model is available iff at least one candidate credential serves (its
   * tuple breaker not OPEN, its credential not SUSPECT/DISABLED). With an
   * EMPTY `candidatePrefixes` (chain-less provider) the SENTINEL tuple is the
   * only gate — consulted via `isAvailable`, so a manual model trip on the
   * sentinel reads out as unavailable exactly like any chained takedown.
   */
  public modelAvailability(modelId: string, candidatePrefixes: string[]): ModelAvailability {
    if (candidatePrefixes.length === 0) {
      // Chain-less: the SENTINEL '' tuple is the only gate (a manual model trip
      // lands there, so it must read out as unavailable, not short-circuit).
      return { available: this.isAvailable(modelId), openPrefixes: [] };
    }

    const openPrefixes: string[] = [];
    for (const prefix of candidatePrefixes) {
      if (this.isModelCredentialOut(modelId, prefix)) {
        openPrefixes.push(prefix);
      }
    }
    return { available: openPrefixes.length < candidatePrefixes.length, openPrefixes };
  }

  /**
   * The breaker state as the ROUTING view sees it — the shadow fold of the
   * `verdict()` contract: under `circuitBreaker.shadow` an AUTOMATIC trip
   * runs its full accounting but never denies service, so counting it as
   * down here would evict session pins the routing path happily serves.
   * MANUAL trips are operator intent, never shadowed, and keep their state
   * verbatim (DISABLED / SUSPECT gating lives in the caller, likewise exempt).
   * `getSnapshot()` is non-consuming, exactly like `getState()`.
   */
  private viewState(breaker: CircuitBreaker): CircuitBreakerState {
    const snap = breaker.getSnapshot();
    return this.rulesForProvider(breaker.provider).shadow && snap.category !== 'MANUAL' ? 'CLOSED' : snap.state;
  }

  /**
   * Model capability view for session-pin eviction (see `ModelHealthView`),
   * folded purely from tuple states — there is no model-level machine. A
   * tuple OPEN does not immediately condemn the model (another credential may
   * serve); 'unavailable' requires EVERY candidate to be out (operator
   * takedowns outrank trial state and serve as 'out', never 'recovering').
   * Chain-less providers degenerate to the sentinel '' tuple alone.
   */
  public modelHealthView(modelId: string, candidatePrefixes: string[]): ModelHealthView {
    const prefixes = candidatePrefixes.length > 0 ? candidatePrefixes : [''];
    let anyHalfOpen = false;
    for (const prefix of prefixes) {
      if (this.isDisabled(modelId, prefix) || this.isSuspect(modelId, prefix)) continue; // takedown: serves as 'out', never 'recovering'
      const tuple = this.tuples.get(modelCredentialKey(modelId, prefix));
      const state = tuple ? this.viewState(tuple.breaker) : 'CLOSED'; // never failed on this credential
      if (state === 'CLOSED') return 'available';
      if (state === 'HALF_OPEN') anyHalfOpen = true;
    }
    return anyHalfOpen ? 'recovering' : 'unavailable';
  }

  /** Administrative SUSPECT flag for the credential this model belongs to. */
  public isSuspect(modelId: string, keyHashPrefix: string): boolean {
    const providerId = this.resolveProvider(modelId);
    if (providerId === 'unknown') return false;
    return this.credentialState.isSuspect(providerId, keyHashPrefix);
  }

  /**
   * Operator takedown for the credential this model belongs to. Unlike SUSPECT it is
   * never set or lifted by runtime evidence — only the console (or the REST twin)
   * flips it, and it survives reconnect, Push and every cooldown.
   */
  public isDisabled(modelId: string, keyHashPrefix: string): boolean {
    const providerId = this.resolveProvider(modelId);
    if (providerId === 'unknown') return false;
    return this.credentialState.isDisabled(providerId, keyHashPrefix);
  }

  /**
   * The single NON-CONSUMING "out of service" predicate
   * for one (model, credential) tuple: credential SUSPECT/DISABLED, or its
   * breaker currently not peek-allowed. NEVER takes a HALF_OPEN probe slot —
   * the consuming gate is `canExecuteScoped()` at the execution site only.
   * Selection (credential-selection.ts), the prober plan (health-prober.ts)
   * and `modelAvailability()` above all route through this one implementation.
   */
  public isModelCredentialOut(modelId: string, keyHashPrefix: string): boolean {
    // Operator takedown outranks every runtime signal: it is the one state that
    // NEVER auto-returns, so it is checked first and shared by all three
    // consumers (selection, prober plan, model availability) through this gate.
    if (this.isDisabled(modelId, keyHashPrefix)) return true;
    if (this.isSuspect(modelId, keyHashPrefix)) return true;
    const tuple = this.tuples.get(modelCredentialKey(modelId, keyHashPrefix));
    return tuple !== undefined && !tuple.breaker.peekExecute().allowed;
  }

  /**
   * Probe trial admission — the single consuming gate for synthetic recovery
   * probes, mirroring the real-traffic gate (`canExecuteScoped`): the call
   * drives the OPEN→HALF_OPEN transition once the cooldown elapses and
   * consumes a HALF_OPEN trial slot, so synthetic and real trials never race
   * on the quota. Returns the prefix the probe OUTCOME must be recorded
   * against, or undefined when the trial is denied (slot already held by a
   * real canary, still cooling, nothing to recover).
   *
   * Usually that prefix is the probe target itself. When the target never
   * failed (the representative-credential pick for a model-scope trip) there
   * is no tuple to recover — the trial belongs to the model's active (due)
   * tuple, and the outcome closes THAT one, otherwise a successful probe
   * would leave the active breaker HALF_OPEN forever (slot never released,
   * outcome recorded on a tuple that holds no trial).
   */
  public acquireProbeTrial(
    modelId: string,
    keyHashPrefix: string | undefined
  ): { recordPrefix: string | undefined } | undefined {
    const own = this.tuples.get(modelCredentialKey(modelId, keyHashPrefix ?? ''));
    if (own) {
      // The own tuple takes priority ONLY when it is the one that needs
      // recovery (HALF_OPEN / OPEN with an expired cooldown). A CLOSED own
      // tuple must NOT swallow the trial: the probe would execute against the
      // representative credential but record its outcome on the healthy
      // representative's ladder, leaving the model's ACTIVE tuple HALF_OPEN
      // forever (slot never consumed there, verdict never delivered there).
      const ownSnap = own.breaker.getSnapshot();
      const ownDue =
        ownSnap.state === 'HALF_OPEN' || (ownSnap.state === 'OPEN' && ownSnap.remainingCooldownMs <= 0);
      if (ownDue) {
        // Mirror planProbes' SUSPECT rule on the own-tuple path too: a
        // SUSPECT credential must be reconnected, not probed. DISABLED is the
        // operator's takedown — same verdict, it never auto-returns either.
        if (this.isSuspect(modelId, keyHashPrefix ?? '')) return undefined;
        if (this.isDisabled(modelId, keyHashPrefix ?? '')) return undefined;
        const check = own.breaker.canExecute();
        if (check.transitioned) this.schedulePersist();
        return check.allowed ? { recordPrefix: keyHashPrefix } : undefined;
      }
      // Own tuple healthy — the trial belongs to whichever model tuple is
      // active, resolved by the scan below.
    }
    for (const tuple of this.tuples.values()) {
      if (tuple.modelId !== modelId) continue;
      // getSnapshot() is a pure effective read (OPEN past its cooldown reads
      // HALF_OPEN); canExecute() below materializes the transition and takes
      // the trial slot in one consuming call.
      const snap = tuple.breaker.getSnapshot();
      const due = snap.state === 'HALF_OPEN' || (snap.state === 'OPEN' && snap.remainingCooldownMs <= 0);
      if (!due) continue;
      // Mirror planProbes' SUSPECT rule: a SUSPECT credential must be
      // reconnected, not probed — activating its tuple here would burn the one
      // HALF_OPEN trial slot a cycle offers on a target the plan phase would
      // never pick. DISABLED is the same story (a takedown never auto-returns):
      // skip it and let the scan fall through to a healthy sibling tuple.
      if (this.isSuspect(modelId, tuple.keyHashPrefix)) continue;
      if (this.isDisabled(modelId, tuple.keyHashPrefix)) continue;
      const check = tuple.breaker.canExecute();
      if (check.transitioned) this.schedulePersist();
      if (check.allowed) return { recordPrefix: tuple.keyHashPrefix };
    }
    return undefined;
  }

  /** Retire a model: every tuple breaker and identity bookkeeping goes with it
   *  (the registry's hot pool sync — a removed model must not ghost through
   *  provider-credential expansion or snapshots). */
  public dropModel(modelId: string): void {
    this.schedulePersist();
    for (const [key, tuple] of Array.from(this.tuples)) {
      if (tuple.modelId === modelId) this.tuples.delete(key);
    }
    this.clearThrottleObservationsForModel(modelId);
    this.modelProviders.delete(modelId);
    this.modelTiers.delete(modelId);
  }

  /** Drop every tuple and throttle observation of a provider that left the
   *  pool through the hot pool sync — the state of a provider whose chain is
   *  merely empty right now is kept by registerCredentialChain instead. */
  public dropProviderState(providerId: string): void {
    this.chainPrefixes.delete(providerId);
    let changed = false;
    for (const [key, tuple] of Array.from(this.tuples)) {
      if (tuple.provider !== providerId) continue;
      this.tuples.delete(key);
      changed = true;
    }
    const obsPrefix = `${providerId}\u0000`;
    for (const key of Array.from(this.throttleObservations.keys())) {
      if (!key.startsWith(obsPrefix)) continue;
      this.throttleObservations.delete(key);
      changed = true;
    }
    if (changed) this.schedulePersist();
  }

  public getCredentialStateStore(): CredentialStateStore {
    return this.credentialState;
  }

  // -- Breaker memory persistence ---------

  /**
   * Attach the on-disk breaker memory. NOT done by the constructor: the boot
   * path attaches only after every config model is registered, and test /
   * harness registries never attach at all — their breakers stay exactly as
   * in-memory as they always were.
   */
  public attachStateStore(store: BreakerStateStore): void {
    this.stateStore = store;
  }

  /**
   * Rehydrate tuple breakers from disk. Records for models the registry no
   * longer knows (config removed/renamed them over the restart) are DROPPED,
   * so the file self-cleans and removed models never ghost through snapshots
   * or provider-credential trip expansion. OPEN records whose reasonCode belongs
   * to a now-disabled trip rule are skipped too — the startup reconciliation
   * of spec invariant 2: closing a rule must not resurrect a cooldown nobody
   * asked for (the same filter runs live in `applyConfig` at every hot-apply,
   * invariant 6). Pre-tuple files carried a `models[]` layer; those records
   * are IGNORED (the model level is a derived view now). Returns the applied
   * tuple count.
   */
  public restoreState(): { breakers: number } {
    const file = this.stateStore?.load();
    if (!file) return { breakers: 0 };
    const allowedPrefix = (providerId: string, prefix: string): string | undefined => {
      const chain = this.chainPrefixes.get(providerId);
      if (!chain) return prefix;
      const allowed = chain.length > 0 ? chain : [''];
      if (allowed.includes(prefix)) return prefix;
      // Legacy single-credential sentinel migrates to the real prefix; a
      // removed credential is a ghost and is dropped.
      if (prefix === '' && chain.length === 1) return chain[0];
      return undefined;
    };
    let breakers = 0;
    for (const rec of file.breakers) {
      // `''` (the chain-less SENTINEL tuple) is a real key — only undefined is
      // absent; dropping it would erase a chain-less provider's ENTIRE breaker
      // memory on every restart.
      if (rec.keyHashPrefix === undefined || !this.modelProviders.has(rec.modelId)) continue;
      const owner = this.resolveProvider(rec.modelId);
      const disabled = CircuitBreakerManager.disabledTripReasonCodes(this.rulesForProvider(owner));
      if (rec.state === 'OPEN' && rec.reasonCode !== undefined && disabled.has(rec.reasonCode)) continue;
      const prefix = allowedPrefix(owner, rec.keyHashPrefix);
      if (prefix === undefined) continue;
      // getOrCreateTuple resolves the owner from the registry (resolveProvider).
      const tuple = this.getOrCreateTuple(rec.modelId, prefix);
      tuple.breaker.applyRecord(rec);
      tuple.lastScope = rec.scope;
      breakers++;
    }
    for (const obs of file.throttleObservations ?? []) {
      if (this.modelProviders.get(obs.modelId) !== obs.provider) continue;
      const prefix = allowedPrefix(obs.provider, obs.keyHashPrefix);
      if (prefix === undefined || !Number.isFinite(obs.atMs) || obs.atMs < 0) continue;
      const key = `${obs.provider}\u0000${prefix}`;
      const list = this.throttleObservations.get(key) ?? [];
      const prior = list.find((o) => o.modelId === obs.modelId);
      if (prior) {
        if (obs.atMs > prior.atMs) prior.atMs = obs.atMs;
      } else {
        list.push({ modelId: obs.modelId, atMs: obs.atMs });
      }
      this.throttleObservations.set(key, list);
    }
    return { breakers };
  }

  /** Trip reasonCodes whose owning rule is disabled — those records/breakers reconcile away (invariant 2). */
  private static disabledTripReasonCodes(rules: ResolvedBreakerRules): Set<BreakerReasonCode> {
    const out = new Set<BreakerReasonCode>();
    const t = rules.trip;
    if (!t.quota.enabled) out.add('breaker.quota');
    if (!t.auth.enabled) out.add('breaker.auth');
    // rateLimit OFF downgrades new 429s to counted failures; an existing hard
    // 429 block belongs to the disabled rule just the same.
    if (!t.rateLimit.enabled) out.add('breaker.rate_limit');
    if (!t.consecutiveFailures.enabled) out.add('breaker.consecutive');
    if (!t.failureRate.enabled) out.add('breaker.rate_window');
    // breaker.canary wraps whatever cause tripped it (never a rule's direct
    // record), breaker.manual is operator intent — neither reconciles.
    return out;
  }

  /** The live full-state file (called by the debounced store, never hot-path). */
  private buildStateFile(): BreakerStateFile {
    const throttleObservations: ThrottleObservationRecord[] = [];
    for (const [key, list] of this.throttleObservations) {
      const sep = key.indexOf('\u0000');
      if (sep <= 0) continue;
      const provider = key.slice(0, sep);
      const keyHashPrefix = key.slice(sep + 1);
      for (const obs of list) {
        throttleObservations.push({ provider, keyHashPrefix, modelId: obs.modelId, atMs: obs.atMs });
      }
    }
    return {
      version: 3,
      savedAt: this.nowFn(),
      breakers: Array.from(this.tuples.values(), (t) => ({
        ...t.breaker.toRecord(),
        keyHashPrefix: t.keyHashPrefix,
        // The scope label rides the breaker record so scope-symmetric recovery
        // survives restarts (the frontend keys its recover action off it).
        ...(t.lastScope ? { scope: t.lastScope } : {}),
      })),
      throttleObservations,
    };
  }

  /**
   * Schedule a debounced snapshot at every public mutation entry point. Lazy
   * internal transitions (OPEN->HALF_OPEN on a gate check, canary-slot
   * accounting) need no hook of their own: a request that consumes a probe
   * slot always ends in recordSuccess/recordFailure, which schedules here.
   */
  private schedulePersist(): void {
    if (!this.stateStore) return;
    this.stateStore.requestSave(() => this.buildStateFile());
  }

  /** Success on the sentinel '' tuple — the chain-less legacy path. */
  public recordSuccess(modelId: string): void {
    this.schedulePersist();
    this.getOrCreateTuple(modelId, '').breaker.recordSuccess();
  }

  /** Provider owner of a model as this registry knows it ('unknown' when never seen). */
  private resolveProvider(modelId: string, provider?: string): string {
    if (provider && provider !== 'unknown') return provider;
    return this.modelProviders.get(modelId) ?? 'unknown';
  }

  /**
   * Success for one (model, credential) tuple. Without a prefix this is the
   * sentinel-tuple `recordSuccess(modelId)` (chain-less path).
   */
  public recordSuccessScoped(modelId: string, keyHashPrefix?: string, provider?: string): void {
    this.schedulePersist();
    if (!keyHashPrefix) {
      this.recordSuccess(modelId);
      return;
    }
    const owner = this.resolveProvider(modelId, provider);
    const tuple = this.tuples.get(modelCredentialKey(modelId, keyHashPrefix));
    if (tuple) {
      tuple.breaker.recordSuccess();
    } else if (owner !== 'unknown') {
      // A success on a never-failed tuple still has to name the owner, or the
      // provider-credential expansion would not know which provider this model belongs to.
      this.getOrCreateTuple(modelId, keyHashPrefix, owner);
    }
  }

  public recordFailure(modelId: string, diagnosis: ErrorDiagnosis, provider = 'unknown'): void {
    this.recordFailureScoped(modelId, diagnosis, provider, undefined);
  }

  /**
   * Record a failure and EXPAND it over the blast radius
   * the rule gate resolved. The credential actually used comes from the
   * caller's prefix OR the registry-stamped `diagnosis.usedKeyHashPrefix` —
   * a degenerate selection (all-unhealthy / no-session) still executed on a
   * chain credential, and its stamp is ground truth. Without either, the
   * failure is chain-less and lands on the sentinel '' tuple.
   *
   *   'model_credential' -> this one (model, credential) tuple
   *   'provider_credential' -> every model this provider credential can reach; SUSPECT if diagnosed
   *   'model'            -> EVERY tuple of the modelId (fan-out accounting: each tuple's
   *                         ladder sees the model-level failure, so one key serving a
   *                         dying upstream trips the whole model at the threshold)
   *   'provider'         -> EVERY tuple of EVERY model of the provider (host-level
   *                         failure; same equal fan-out accounting, one ladder rung
   *                         per tuple per failed request)
   *
   * A rule `scope` override replaces the classifier's blast radius here —
   * AFTER credential attribution (invariant 4).
   *
   * `chainPrefixes` (optional, orchestrator-only) widens the model- and
   * provider-scope fan-out to the full credential chain so the trip covers
   * keys that never served the failing attempt.
   */
  public recordFailureScoped(
    modelId: string,
    diagnosis: ErrorDiagnosis,
    provider?: string,
    keyHashPrefix?: string,
    chainPrefixes?: readonly string[]
  ): FailureAttribution | undefined {
    // Quota linkage: every QUOTA_EXHAUSTED diagnosis
    // lands a row in the quota_events ledger at this single join point —
    // BEFORE rule gating, because the event plane is observability and the
    // trip decision is policy (turning quota tripping OFF must not blind the
    // ledger). Failed requests never enter the trace table (that plane
    // records executed turns); this ledger is their quota-shaped counterpart.
    // Fire-and-forget fail-open: a ledger error must never disturb the
    // breaker record it piggybacks on.
    // Attribution ground truth: the caller's selection prefix may be absent
    // (all-unhealthy / all-disabled / no-session degeneracies still execute on
    // the default credential), but `registry.execute` stamped the credential that
    // ACTUALLY served the failed attempt onto the error, and the classifier
    // carried it here as `diagnosis.usedKeyHashPrefix`. That stamp — not the
    // selection outcome — is what scopes the trip: a credential-fault error
    // (quota/auth/per-credential 429) must never degrade to the model level
    // just because selection returned no prefix.
    const attributed = keyHashPrefix ?? diagnosis.usedKeyHashPrefix;
    if (diagnosis.category === 'QUOTA_EXHAUSTED') {
      try {
        recordQuotaEvent({
          providerId: provider ?? this.modelProviders.get(modelId) ?? 'unknown',
          keyHashPrefix: attributed,
          modelId,
          statusCode: diagnosis.statusCode,
          reason: diagnosis.reason,
        });
      } catch {
        // fail open
      }
    }
    this.schedulePersist();
    return this.applyFailure(modelId, diagnosis, provider, attributed, chainPrefixes);
  }

  /**
   * Record a PROBE verdict: the trial was started on `duePrefix`, the ping
   * physically ran through `probePrefix`. Two facts, two deliveries:
   *
   *   1. the PHYSICAL fact — recorded against `probePrefix` (the credential
   *      `registry.execute` actually stamped), never against the active tuple,
   *      which was not the one probed. Attribution is load-bearing: the
   *      credential blast radius (every model of that credential), the SUSPECT
   *      mark and the `quota_events` row all hang off it, so charging the active
   *      prefix would cool and possibly mark a HEALTHY credential that never
   *      failed while the credential that did stays CLOSED — and the SUSPECT
   *      token is never set from a probe (§6), which holds only while this
   *      direction is right;
   *   2. the active tuple's verdict, when the blast radius in (1) did not
   *      already reach it — model_credential-scoped, never fanned out, because the trial
   *      slot lives on that tuple and an OPEN tuple that took no rung would
   *      strand it (a dead model must re-cool exactly as serving traffic would).
   *
   * Complementary: (1) alone leaves the active tuple uncooled whenever the
   * physical answer was narrower than the model, (2) alone leaves the real
   * culprit uncooled when the representative was not the active credential.
   */
  public recordProbeFailure(
    modelId: string,
    diagnosis: ErrorDiagnosis,
    provider: string | undefined,
    duePrefix: string | undefined,
    probePrefix: string | undefined,
    options?: { syntheticTimeout?: boolean }
  ): FailureAttribution | undefined {
    if (options?.syntheticTimeout) {
      // A synthetic wall-clock timeout is NOT upstream evidence: it must never
      // fan out to sibling credentials or wider scopes. Charge only the
      // physically probed tuple and the due tuple that owns the trial slot.
      // Mirror applyFailure: with the breaker globally OFF, or a dropped /
      // non-tripping class, no verdict is applied — the affected tuples still
      // take the no-op delivery so a HALF_OPEN trial slot is released, but no
      // tuple is created, no `lastScope` is stamped, and the ledger gets no
      // fabricated trip attribution.
      if (!this.config.enabled) return undefined;
      const owner = this.resolveProvider(modelId, provider);
      const dispatch = this.dispatchFailure(diagnosis, this.rulesForProvider(owner));
      const isNoOp =
        dispatch.kind === 'drop' || (dispatch.kind === 'as-is' && !diagnosis.shouldTripBreaker);
      const attributed = probePrefix ?? diagnosis.usedKeyHashPrefix;
      const targets = new Set<string>();
      if (attributed !== undefined) targets.add(attributed);
      if (duePrefix !== undefined) targets.add(duePrefix);
      if (targets.size === 0) targets.add('');
      if (!isNoOp) this.schedulePersist();
      for (const prefix of targets) {
        const tuple = this.getOrCreateTuple(modelId, prefix, owner);
        if (!isNoOp && tuple.breaker.getState() !== 'OPEN') tuple.lastScope = 'model_credential';
        this.deliverFailure(tuple, dispatch, diagnosis);
      }
      return isNoOp ? undefined : { scope: 'model_credential', basis: 'classifier' };
    }
    // A missing probe prefix still resolves to the physical stamp inside
    // recordFailureScoped (`keyHashPrefix ?? diagnosis.usedKeyHashPrefix`).
    const attribution = this.recordFailureScoped(modelId, diagnosis, provider, probePrefix);
    // Mirror applyFailure's branch condition: a model or provider scope (or a
    // chain-less attribution, which degenerates to model) already delivered to
    // every existing tuple of the model, the active one included. A '' active
    // prefix is the sentinel tuple, not a credential — anything else here
    // would fan out twice.
    const physicalScope = this.effectiveScope(diagnosis, provider);
    if (physicalScope === 'model' || physicalScope === 'provider') return attribution;
    const attributed = probePrefix ?? diagnosis.usedKeyHashPrefix;
    if (!attributed) return attribution;
    if (!duePrefix || duePrefix === attributed) return attribution;
    this.deliverScoped(modelId, diagnosis, provider, duePrefix);
    return attribution;
  }

  /** Failure evidence on EXACTLY one (model, credential) tuple. The rule gate
   *  still applies (a disabled counting rule drops it); the blast radius does
   *  not — no fan-out, so a verdict recorded elsewhere is never doubled. */
  private deliverScoped(
    modelId: string,
    diagnosis: ErrorDiagnosis,
    provider: string | undefined,
    keyHashPrefix: string
  ): void {
    this.schedulePersist();
    const owner = this.resolveProvider(modelId, provider);
    const tuple = this.getOrCreateTuple(modelId, keyHashPrefix, owner);
    tuple.lastScope = 'model_credential';
    this.deliverFailure(tuple, this.dispatchFailure(diagnosis, this.rulesForProvider(owner)), diagnosis);
  }

  /** How one resolved diagnosis enters one tuple breaker (rules already resolved). */
  private deliverFailure(tuple: ModelCredentialRecord, dispatch: BreakerFailureDispatch, diagnosis: ErrorDiagnosis): void {
    switch (dispatch.kind) {
      case 'drop':
        // NOTE: on a fan-out scope this releases a HALF_OPEN slot on EVERY
        // target tuple — including a concurrent REAL canary's slot on a
        // sibling tuple (guards prevent underflow; the skew is maxProbes
        // temporarily exceeded, not corruption, and only matters for
        // successThreshold > 1 configs). Accepted: drop is the rare
        // rule-disabled path, and the alternative (per-tuple slot tracking)
        // costs more complexity than the skew.
        tuple.breaker.releaseProbeSlot();
        return;
      case 'hard':
        tuple.breaker.recordHardTrip(diagnosis, dispatch.cooldownMs);
        return;
      case 'count':
        tuple.breaker.recordFailure(dispatch.diagnosis);
        return;
      default:
        tuple.breaker.recordFailure(diagnosis);
    }
  }

  /**
   * The manager-side rule gate (spec invariant 1) — the single join point for
   * the orchestrator AND the ActiveHealthProber (which classifies WITHOUT any
   * circuit config; that gap is closed HERE, never by feeding config to the
   * classifier). Everything rule-shaped is resolved against the diagnosis:
   *
   *   - a counting / trip rule OFF drops the class (a consumed HALF_OPEN probe slot
   *     still releases — non-penalty outcomes must never strand the trial);
   *   - hard-trip durations come from trip.quota/auth.cooldownMs, or from
   *     retryAfterSeconds clamped by trip.rateLimit params — NEVER from
   *     diagnosis.minCooldownMs (that is a statistical-path floor only);
   *   - the throttle hard/counted boundary re-derives from hardTripAboveMs, and
   *     trip.rateLimit OFF downgrades long-Retry-After 429 throttles to counted
   *     statistical failures whose Retry-After-derived floor still flows
   *     through max(min, computed) (rule #3);
   *   - the effective `scope` override picks the blast radius (credential
   *     expansion needs the attribution this call site already has).
   *
   * Never rewrites category/isRetriable (invariant 3): adjustments ride on a
   * copy, the caller's diagnosis object stays untouched.
   */
  private applyFailure(
    modelId: string,
    diagnosis: ErrorDiagnosis,
    provider?: string,
    keyHashPrefix?: string,
    chainPrefixes?: readonly string[]
  ): FailureAttribution | undefined {
    // Global disable: no breaker verdict is applied, no tuple is created, and
    // no throttle observation accumulates while the circuit breaker is OFF.
    if (!this.config.enabled) return undefined;

    const owner = this.resolveProvider(modelId, provider);
    const r = this.rulesForProvider(owner);
    const dispatch = this.dispatchFailure(diagnosis, r);
    const attribution = this.attributionFor(diagnosis, owner);
    const scope = attribution.scope;

    // A dropped class or a non-tripping pass-through (e.g. HTTP 400 CLIENT_ERROR
    // while clientErrors counting is off) never applies a breaker verdict: still
    // deliver the no-op so existing tuple/snapshot queries see a CLOSED breaker
    // with 0 requests and HALF_OPEN tuples release their probe slot, WITHOUT
    // mutating lastScope, calling considerThrottleEscalation, marking SUSPECT,
    // or fabricating tripScope attribution in the failure ledger.
    const isNoOp =
      dispatch.kind === 'drop' || (dispatch.kind === 'as-is' && !diagnosis.shouldTripBreaker);
    if (isNoOp) {
      if (scope === 'provider') {
        for (const targetId of this.providerModelIds(owner)) {
          for (const tuple of this.modelTupleTargets(targetId, owner, chainPrefixes)) {
            this.deliverFailure(tuple, dispatch, diagnosis);
          }
        }
      } else if (scope === 'model' || !keyHashPrefix) {
        for (const tuple of this.modelTupleTargets(modelId, owner, scope === 'model' ? chainPrefixes : undefined)) {
          this.deliverFailure(tuple, dispatch, diagnosis);
        }
      } else if (scope === 'model_credential') {
        this.deliverFailure(this.getOrCreateTuple(modelId, keyHashPrefix, owner), dispatch, diagnosis);
      } else {
        if (!this.modelProviders.has(modelId)) this.modelProviders.set(modelId, owner);
        const rowTargets = new Set(this.providerCredentialModelIds(owner, keyHashPrefix));
        rowTargets.add(modelId);
        for (const targetId of rowTargets) {
          this.deliverFailure(this.getOrCreateTuple(targetId, keyHashPrefix, owner), dispatch, diagnosis);
        }
      }
      return undefined;
    }

    const deliver = (tuple: ModelCredentialRecord, appliedScope: TripScope): void => {
      // Never overwrite lastScope on an already-OPEN tuple (e.g. an operator's
      // MANUAL model-credential trip absorbed by recordFailure/recordHardTrip): console
      // recovery keys off snapshot.scope.
      const wasOpen = tuple.breaker.getState() === 'OPEN';
      if (!wasOpen) tuple.lastScope = appliedScope;
      this.deliverFailure(tuple, dispatch, diagnosis);
    };

    if (scope === 'provider') {
      // Host blast radius: every model of the provider, every credential.
      // The chain prefixes belong to the provider (one baseUrl, one chain),
      // so the caller's chain widens every model's fan-out alike.
      for (const targetId of this.providerModelIds(owner)) {
        for (const tuple of this.modelTupleTargets(targetId, owner, chainPrefixes)) {
          deliver(tuple, 'provider');
        }
      }
      return attribution;
    }
    if (scope === 'model' || !keyHashPrefix) {
      // Model blast radius: every tuple of the model (chain prefixes widen the
      // fan-out; a chain-less provider degenerates to the sentinel tuple).
      for (const tuple of this.modelTupleTargets(modelId, owner, scope === 'model' ? chainPrefixes : undefined)) {
        deliver(tuple, 'model');
      }
      // A provider-credential (or model_credential) verdict with NO attribution degenerates to
      // the model sentinel — report what was actually cooled, not what the
      // classifier asked for.
      return scope === 'model' ? attribution : { scope: 'model', basis: attribution.basis };
    }
    if (scope === 'model_credential') {
      // An explicit `trip.rateLimit.scope: 'model_credential'` rule override forbids
      // automatic escalation to the credential. Check escalation BEFORE
      // delivering the single-tuple failure so the triggering Nth model is
      // counted once, never twice. An already-OPEN tuple absorbs evidence, so
      // its repeat 429 must not teach the escalation window either.
      const target = this.getOrCreateTuple(modelId, keyHashPrefix, owner);
      if (attribution.basis !== 'rule' && target.breaker.getState() !== 'OPEN') {
        const escalated = this.considerThrottleEscalation(modelId, diagnosis, owner, keyHashPrefix, dispatch, r);
        if (escalated) return { scope: 'provider_credential', basis: 'escalation' };
      }
      deliver(target, 'model_credential');
      return attribution;
    }
    // provider-credential scope: the credential is the problem, on every model of its provider it can serve.
    if (!this.modelProviders.has(modelId)) this.modelProviders.set(modelId, owner);
    const rowTargets = new Set(this.providerCredentialModelIds(owner, keyHashPrefix));
    rowTargets.add(modelId);
    for (const targetId of rowTargets) {
      deliver(this.getOrCreateTuple(targetId, keyHashPrefix, owner), 'provider_credential');
    }
    // SUSPECT is administrative and auth-only: quota recovers by itself, a
    // dead key does not (Decision 6). The flag rides on the trip (spec: mark
    // SUSPECT "on trip"): with the auth rule OFF the 401 is "ignore" (rule
    // semantics #2 — neither trips nor counts), so nothing is flagged. Manual
    // trips never set it, and trip.auth.markSuspect:false stops NEW flags
    // only — existing suspect-credentials.json entries keep gating selection
    // until operator clear (invariant 2: toggles never clear existing flags).
    if (diagnosis.credentialSuspect && !r.shadow && r.trip.auth.enabled && r.trip.auth.markSuspect) {
      this.credentialState.mark(owner, keyHashPrefix, diagnosis.reason);
    }
    return attribution;
  }

  /**
   * Escalation from a run of model-credential-scoped throttles to a provider-credential trip
   * (`circuitBreaker.rules.trip.rateLimit.escalate`).
   *
   * A plain 429 names ONE model's admission
   * window, so the trip stays on the (model, credential) tuple. When the SAME
   * credential throttles `escalate.distinctModels` DISTINCT models inside
   * `escalate.windowMs`, the ceiling is no longer one model's queue — the trip
   * widens to every model that credential can serve, for a short, self-healing
   * `escalate.cooldownMs`. Counting distinct MODELS (one observation per model,
   * deduped) is what stops one busy model from tripping the whole credential.
   *
   * Deliberately NOT a SUSPECT mark: the key is alive, it is only being metered
   * (Decision 6 — quota recovers by itself). One burst buys one escalated trip:
   * the observations are consumed, so a long thrash does not re-trip forever on
   * stale evidence.
   */
  private considerThrottleEscalation(
    modelId: string,
    diagnosis: ErrorDiagnosis,
    owner: string,
    keyHashPrefix: string,
    dispatch: BreakerFailureDispatch,
    rules: ResolvedBreakerRules
  ): boolean {
    const esc = rules.trip.rateLimit.escalate;
    if (!esc.enabled || !rules.trip.rateLimit.enabled) return false;
    // Only counted plain 429s (short/no Retry-After) teach the escalation
    // window: a long-RA hard trip is already in effect, and the OFF-downgrade
    // of a long RA (or an OPEN-absorbed repeat) must not manufacture evidence.
    if (diagnosis.category !== 'RATE_LIMITED' || dispatch.kind !== 'count') return false;
    const rawRaMs = diagnosis.retryAfterSeconds !== undefined ? diagnosis.retryAfterSeconds * 1000 : undefined;
    if (
      rawRaMs !== undefined &&
      Number.isFinite(rawRaMs) &&
      rawRaMs > rules.trip.rateLimit.hardTripAboveMs
    ) {
      return false;
    }

    const now = this.nowFn();
    const key = `${owner}\u0000${keyHashPrefix}`;
    const fresh = (this.throttleObservations.get(key) ?? []).filter((o) => o.atMs > now - esc.windowMs);
    const seen = new Map(fresh.map((o) => [o.modelId, o] as const));
    seen.set(modelId, { modelId, atMs: now });
    const observations = [...seen.values()];
    this.throttleObservations.set(key, observations);
    if (observations.length < esc.distinctModels) return false;

    this.throttleObservations.delete(key);
    if (!this.modelProviders.has(modelId)) this.modelProviders.set(modelId, owner);
    const rowTargets = new Set(this.providerCredentialModelIds(owner, keyHashPrefix));
    rowTargets.add(modelId);
    for (const targetId of rowTargets) {
      const tuple = this.getOrCreateTuple(targetId, keyHashPrefix, owner);
      const snap = tuple.breaker.getSnapshot();
      // Skip already-OPEN tuples entirely: their longer cooldown and visible
      // scope survive the escalation untouched.
      if (snap.state === 'OPEN') continue;
      // Preserve any longer existing cooldown instead of shortening it to the
      // escalation duration (e.g. a triggering failure's own Retry-After floor).
      const cooldownMs = Math.max(esc.cooldownMs, snap.currentCooldownMs, snap.remainingCooldownMs);
      tuple.lastScope = 'provider_credential';
      this.deliverFailure(tuple, { kind: 'hard', cooldownMs }, diagnosis);
    }
    return true;
  }

  /** How a diagnosis enters a breaker, fully resolved by the rules (never by the breaker guessing). */
  private dispatchFailure(diagnosis: ErrorDiagnosis, rules: ResolvedBreakerRules = this.rules): BreakerFailureDispatch {
    const r = rules;
    switch (diagnosis.category) {
      case 'QUOTA_EXHAUSTED':
        if (!r.trip.quota.enabled) return { kind: 'drop' };
        return { kind: 'hard', cooldownMs: r.trip.quota.cooldownMs };
      case 'AUTHENTICATION_ERROR':
        if (!r.trip.auth.enabled) return { kind: 'drop' };
        return { kind: 'hard', cooldownMs: r.trip.auth.cooldownMs };
      case 'RATE_LIMITED': {
        // Re-derive the hard/counted boundary from the rule param — the
        // classifier's copy (retry.inplace.maxRateLimitWaitMs by default) only
        // steers the in-place retry decision, never the breaker.
        const rawRaMs = diagnosis.retryAfterSeconds !== undefined ? diagnosis.retryAfterSeconds * 1000 : undefined;
        const raMs = rawRaMs !== undefined && Number.isFinite(rawRaMs) && rawRaMs >= 0 ? rawRaMs : undefined;
        const hard = raMs !== undefined && raMs > r.trip.rateLimit.hardTripAboveMs;
        if (r.trip.rateLimit.enabled && hard) {
          return { kind: 'hard', cooldownMs: this.rateLimitCooldownMs(raMs, r) };
        }
        // Counted (short burst, no Retry-After, or the OFF-downgrade of a long
        // RA): the RA-derived floor still flows through max(min, computed).
        const floor = raMs !== undefined ? this.rateLimitCooldownMs(raMs, r) : r.counting.rateLimitErrors.minCooldownMs;
        return { kind: 'count', diagnosis: { ...diagnosis, hardTrip: false, minCooldownMs: floor } };
      }
      case 'SERVICE_UNAVAILABLE': {
        if (!r.counting.serverErrors.enabled) return { kind: 'drop' };
        // A wait the endpoint STATED (Retry-After on a 5xx, or on the 408/425
        // that keeps this class) is honored as a cooldown FLOOR, never as a
        // class change: 503 means the endpoint is unavailable, not "you are
        // throttled" (RFC 9110 §15.6.4), so it stays model-scoped, stays under
        // `counting.serverErrors.enabled` and keeps its in-place retry — but
        // re-dialing sooner than the endpoint asked for is how a recovering
        // upstream gets pushed back over. The floor is clamped by the same
        // GLOBAL ceiling the 429 path uses; with no stated wait this is the
        // configured floor, unchanged.
        const rawRaMs = diagnosis.retryAfterSeconds !== undefined ? diagnosis.retryAfterSeconds * 1000 : undefined;
        const raMs = rawRaMs !== undefined && Number.isFinite(rawRaMs) && rawRaMs >= 0 ? rawRaMs : undefined;
        const floor =
          raMs !== undefined
            ? Math.max(r.counting.serverErrors.minCooldownMs, Math.min(raMs, this.cooldownCeilingMs()))
            : r.counting.serverErrors.minCooldownMs;
        return {
          kind: 'count',
          diagnosis: { ...diagnosis, hardTrip: false, minCooldownMs: floor },
        };
      }
      case 'UNKNOWN':
        if (!r.counting.unknownErrors.enabled) return { kind: 'drop' };
        return {
          kind: 'count',
          diagnosis: { ...diagnosis, hardTrip: false, minCooldownMs: r.counting.unknownErrors.minCooldownMs },
        };
      case 'CLIENT_ERROR':
        if (!r.counting.clientErrors.enabled) {
          // Untouched pass-through: today's non-penalty path (releases a probe
          // slot, counts nothing).
          return { kind: 'as-is' };
        }
        // Counted as a failure — the tripping rule's own ladder applies (no
        // cooldown floor param on this row).
        return { kind: 'count', diagnosis: { ...diagnosis, shouldTripBreaker: true, hardTrip: false } };
      default:
        // MANUAL and anything without a rule owner: pass through as recorded.
        return { kind: 'as-is' };
    }
  }

  /** GLOBAL cooldown ceiling — the clamp cap every stated-wait floor shares. */
  private cooldownCeilingMs(): number {
    const raw = this.config.maxCooldownMs;
    return typeof raw === 'number' && Number.isFinite(raw) && raw >= 0
      ? raw
      : DEFAULT_CIRCUIT_BREAKER_CONFIG.maxCooldownMs;
  }

  /** Retry-After 429 cooldown: rule `minCooldownMs` floor, GLOBAL maxCooldownMs ceiling (the clamp cap stays global). */
  private rateLimitCooldownMs(raMs: number, rules: ResolvedBreakerRules = this.rules): number {
    return Math.max(rules.trip.rateLimit.minCooldownMs, Math.min(raMs, this.cooldownCeilingMs()));
  }

  /**
   * Blast radius for this diagnosis: the owning rule's `scope` override wins
   * over the classifier's diagnosed scope ('auto' keeps today's). Counted
   * classes feed the two B detectors from one recording path; the first
   * non-auto detector row owns their blast (consecutiveFailures before
   * failureRate — a documented resolution of the spec, which gives both rows
   * a scope cell but one recording decision point).
   */
  private effectiveScope(diagnosis: ErrorDiagnosis, providerId?: string): TripScope {
    return this.attributionFor(diagnosis, providerId).scope;
  }

  /**
   * The blast radius this diagnosis resolves to, and WHAT resolved it — the
   * same computation `applyFailure` fans out on, exposed so the failure ledger
   * can say why a model or credential was cooled (`classifier` / `rule`).
   * Escalation is not visible here: it is a side effect of the recorded model-credential
   * trip, so `recordFailureScoped` reports it on its return value instead.
   */
  public attributionFor(diagnosis: ErrorDiagnosis, providerId?: string): FailureAttribution {
    const override = this.scopeOverride(diagnosis, this.rulesForProvider(providerId));
    if (override !== 'auto') return { scope: override, basis: 'rule' };
    return { scope: diagnosis.tripScope ?? 'model', basis: 'classifier' };
  }

  /** The owning rule's `scope` override for this diagnosis, or 'auto'. */
  private scopeOverride(diagnosis: ErrorDiagnosis, rules: ResolvedBreakerRules = this.rules): BreakerScopeOverride {
    const t = rules.trip;
    let override: BreakerScopeOverride = 'auto';
    switch (diagnosis.category) {
      case 'QUOTA_EXHAUSTED':
        override = t.quota.scope;
        break;
      case 'AUTHENTICATION_ERROR':
        override = t.auth.scope;
        break;
      case 'RATE_LIMITED':
        override = t.rateLimit.scope;
        break;
      case 'SERVICE_UNAVAILABLE':
      case 'UNKNOWN':
      case 'CLIENT_ERROR':
        override = t.consecutiveFailures.scope !== 'auto' ? t.consecutiveFailures.scope : t.failureRate.scope;
        break;
      default:
        break;
    }
    return override;
  }

  /**
   * Effective-ruleset view for the guardrails banner (spec UX rule 6) — the
   * five-switch predicate: automatic tripping is off iff ALL five trip
   * switches are off (counting-off is NOT a route to zero: counted 429 still
   * feeds the detectors). The full resolved ruleset rides along so the UI can
   * render each `auto` cell's live value.
   */
  public getRulesStatus(): BreakerRulesStatus {
    const t = this.rules.trip;
    const switches = [
      t.quota.enabled,
      t.auth.enabled,
      t.rateLimit.enabled,
      t.consecutiveFailures.enabled,
      t.failureRate.enabled,
    ];
    const on = switches.filter(Boolean).length;
    const automatic: AutomaticTrippingStatus = on === switches.length ? 'on' : on === 0 ? 'all_off' : 'partly_off';
    const status: BreakerRulesStatus = { automatic, shadow: this.rules.shadow, rules: this.rules };
    if (this.providerRules.size > 0) status.byProvider = Object.fromEntries(this.providerRules);
    return status;
  }

  /**
   * Manual reset of one MODEL: every tuple breaker of the model (an operator
   * putting a model back in service does not want a stale credential cooldown
   * to keep the aggregate down). SUSPECT is the separate administrative gate
   * and survives every reset path — only `CredentialStateStore.clear()` lifts
   * it. No argument resets every tuple breaker.
   */
  /** Drop throttle-escalation observations for a scoped reset target. */
  private clearThrottleObservationsForModel(modelId: string): void {
    for (const [key, list] of this.throttleObservations) {
      const next = list.filter((o) => o.modelId !== modelId);
      if (next.length === 0) this.throttleObservations.delete(key);
      else if (next.length !== list.length) this.throttleObservations.set(key, next);
    }
  }

  private clearThrottleObservationsForModelCredential(modelId: string, keyHashPrefix: string, owner?: string): void {
    const suffix = `\u0000${keyHashPrefix}`;
    for (const [key, list] of this.throttleObservations) {
      if (owner && owner !== 'unknown') {
        if (key !== `${owner}${suffix}`) continue;
      } else if (!key.endsWith(suffix)) {
        continue;
      }
      const next = list.filter((o) => o.modelId !== modelId);
      if (next.length === 0) this.throttleObservations.delete(key);
      else if (next.length !== list.length) this.throttleObservations.set(key, next);
    }
  }

  private clearThrottleObservationsForProvider(providerId: string): void {
    const prefix = `${providerId}\u0000`;
    for (const key of this.throttleObservations.keys()) {
      if (key.startsWith(prefix)) this.throttleObservations.delete(key);
    }
  }

  private clearThrottleObservationsForProviderCredential(keyHashPrefix: string, providerId?: string): void {
    const suffix = `\u0000${keyHashPrefix}`;
    for (const key of this.throttleObservations.keys()) {
      if (providerId) {
        if (key === `${providerId}${suffix}`) this.throttleObservations.delete(key);
      } else if (key.endsWith(suffix)) {
        this.throttleObservations.delete(key);
      }
    }
  }

  public reset(modelId?: string): { resetCount: number; message: string } {
    this.schedulePersist();
    if (modelId) {
      // Scoped reset clears only this model's throttle observations so unrelated
      // providers/credentials keep their live escalation window.
      this.clearThrottleObservationsForModel(modelId);
      let count = 0;
      for (const tuple of this.tuples.values()) {
        if (tuple.modelId !== modelId) continue;
        tuple.breaker.reset();
        count++;
      }
      if (count === 0) {
        return { resetCount: 0, message: `No circuit breaker found for model '${modelId}'.` };
      }
      return { resetCount: count, message: `Circuit breaker for model '${modelId}' reset to CLOSED.` };
    }
    this.throttleObservations.clear();
    for (const tuple of this.tuples.values()) {
      tuple.breaker.reset();
    }
    const count = this.tuples.size;
    return { resetCount: count, message: `All ${count} circuit breakers successfully reset to CLOSED.` };
  }

  /** Reset one (model, credential) tuple; no prefix degenerates to `reset(modelId)`. */
  public resetScoped(modelId: string, keyHashPrefix?: string): { resetCount: number; message: string } {
    if (!keyHashPrefix) return this.reset(modelId);
    this.schedulePersist();
    const tuple = this.tuples.get(modelCredentialKey(modelId, keyHashPrefix));
    this.clearThrottleObservationsForModelCredential(modelId, keyHashPrefix, tuple?.provider ?? this.modelProviders.get(modelId));
    if (!tuple) {
      return { resetCount: 0, message: `No model-credential breaker for model '${modelId}' on credential '${keyHashPrefix}'.` };
    }
    tuple.breaker.reset();
    return {
      resetCount: 1,
      message: `Circuit breaker for model '${modelId}' on credential '${keyHashPrefix}' reset to CLOSED.`,
    };
  }

  public resetByScope(scope: TripScope, target: ScopeTarget): { resetCount: number; message: string } {
    if (scope === 'model') {
      if (!target.modelId) {
        return { resetCount: 0, message: "scope 'model' requires a model." };
      }
      return this.reset(target.modelId);
    }
    if (scope === 'model_credential') {
      if (!target.modelId || !target.keyHashPrefix) {
        return { resetCount: 0, message: "scope 'model_credential' requires both model and credential." };
      }
      return this.resetScoped(target.modelId, target.keyHashPrefix);
    }
    if (scope === 'provider') {
      if (!target.providerId) {
        return { resetCount: 0, message: "scope 'provider' requires a provider." };
      }
      this.schedulePersist();
      this.clearThrottleObservationsForProvider(target.providerId);
      let count = 0;
      for (const tuple of this.tuples.values()) {
        if (tuple.provider !== target.providerId) continue;
        tuple.breaker.reset();
        count++;
      }
      return {
        resetCount: count,
        message: count
          ? `Reset ${count} model-credential breaker(s) for provider '${target.providerId}'.`
          : `No model-credential breakers found for provider '${target.providerId}'.`,
      };
    }

    // provider_credential: every tuple breaker of this provider credential. SUSPECT is NOT cleared here —
    // it needs the explicit clear endpoint (administrative, not a cooldown).
    if (!target.keyHashPrefix) {
      return { resetCount: 0, message: "scope 'provider_credential' requires a credential (keyHashPrefix)." };
    }
    // Direct breaker.reset() calls bypass the hooked reset/resetScoped
    // entry points, so schedule the debounced snapshot here.
    this.schedulePersist();
    this.clearThrottleObservationsForProviderCredential(target.keyHashPrefix, target.providerId);
    let count = 0;
    for (const tuple of this.tuples.values()) {
      if (tuple.keyHashPrefix !== target.keyHashPrefix) continue;
      if (target.providerId && tuple.provider !== target.providerId) continue;
      tuple.breaker.reset();
      count++;
    }
    return {
      resetCount: count,
      message: count
        ? `Reset ${count} model-credential breaker(s) for provider credential '${target.keyHashPrefix}'.`
        : `No model-credential breakers found for provider credential '${target.keyHashPrefix}'.`,
    };
  }

  /**
   * Manually trip a MODEL: every tuple breaker of the model goes OPEN (admin
   * takes it out of rotation from the console). Persisted with the rest of
   * the breaker memory: the trip survives a restart until its cooldown
   * expires; for a permanent exclusion still use the exclude lists
   * (config.tiers).
   */
  public trip(
    modelId: string,
    options?: ManualTripOptions,
    provider = 'unknown',
    chainPrefixes?: readonly string[]
  ): TripResult {
    this.schedulePersist();
    const targets = this.manualTakedownTargets(modelId, provider, chainPrefixes);
    const cooldownMs = this.manualCooldownMs(options);
    for (const tuple of targets) {
      tuple.lastScope = 'model';
      tuple.breaker.trip(`Manual trip: ${this.manualReason(options)}`, 'MANUAL', cooldownMs, 'breaker.manual', this.manualTripParams(options));
    }
    return {
      tripped: targets.length > 0,
      affected: targets.length,
      message:
        `Circuit breaker for model '${modelId}' manually tripped (OPEN) on ${targets.length} credential(s) ` +
        `for ${CircuitBreakerManager.minutes(cooldownMs)}.`,
    };
  }

  private manualCooldownMs(options?: ManualTripOptions): number {
    const raw = options?.cooldownMs;
    const requested =
      typeof raw === 'number' && Number.isFinite(raw) && raw >= 0
        ? raw
        : MANUAL_TRIP_DEFAULT_COOLDOWN_MS;
    return Math.max(1000, Math.min(requested, MANUAL_TRIP_MAX_COOLDOWN_MS));
  }

  private manualReason(options?: ManualTripOptions): string {
    return options?.reason?.trim() || 'Manual trip via console';
  }

  /** Empty `detail` = console default (the console renders a dedicated label). */
  private manualTripParams(options?: ManualTripOptions): ReasonParams {
    return { detail: options?.reason?.trim() ?? '' };
  }

  /** Human cooldown label shared by the manual trip messages. */
  private static minutes(cooldownMs: number): string {
    return `~${Math.round(cooldownMs / 60000)} min`;
  }

  /** Manual trip of a single (model, credential) tuple. */
  public tripModelCredential(
    modelId: string,
    keyHashPrefix: string,
    options?: ManualTripOptions,
    provider?: string
  ): TripResult {
    this.schedulePersist();
    const tuple = this.getOrCreateTuple(modelId, keyHashPrefix, provider);
    const cooldownMs = this.manualCooldownMs(options);
    tuple.lastScope = 'model_credential';
    tuple.breaker.trip(`Manual trip: ${this.manualReason(options)}`, 'MANUAL', cooldownMs, 'breaker.manual', this.manualTripParams(options));
    return {
      tripped: true,
      affected: 1,
      message:
        `Circuit breaker for model '${modelId}' on credential '${keyHashPrefix}' ` +
        `manually tripped (OPEN) for ${CircuitBreakerManager.minutes(cooldownMs)}.`,
    };
  }

  /**
   * Manually trip a whole provider credential (one credential across the models of its provider it can reach).
   * No SUSPECT mark: a manual trip is a temporary takedown with a cooldown,
   * while SUSPECT is the administrative state an operator must clear by hand.
   */
  public tripProviderCredential(
    keyHashPrefix: string,
    options?: ManualTripOptions,
    providerId?: string
  ): TripResult {
    this.schedulePersist();
    const cooldownMs = this.manualCooldownMs(options);
    const reason = `Manual trip: ${this.manualReason(options)}`;
    // Without an explicit provider the credential's owner(s) are whatever the
    // existing tuple breakers say — a prefix is only ever seen through a provider.
    const owners = new Set<string>();
    if (providerId) owners.add(providerId);
    // When a provider IS given, expansion honors it too — another provider's
    // tuples sharing the same prefix must not mislabel created tuples' owner.
    for (const tuple of this.tuples.values()) {
      if (tuple.keyHashPrefix === keyHashPrefix && (!providerId || tuple.provider === providerId)) {
        owners.add(tuple.provider);
      }
    }

    const targets = new Set<string>();
    for (const tuple of this.tuples.values()) {
      if (tuple.keyHashPrefix === keyHashPrefix && (!providerId || tuple.provider === providerId)) {
        targets.add(tuple.modelId);
      }
    }
    for (const owner of owners) {
      for (const modelId of this.providerCredentialModelIds(owner, keyHashPrefix)) targets.add(modelId);
    }
    for (const modelId of targets) {
      const tuple = this.getOrCreateTuple(modelId, keyHashPrefix, providerId);
      tuple.lastScope = 'provider_credential';
      tuple.breaker.trip(reason, 'MANUAL', cooldownMs, 'breaker.manual', this.manualTripParams(options));
    }
    const label = CircuitBreakerManager.minutes(cooldownMs);
    return {
      tripped: targets.size > 0,
      affected: targets.size,
      message: targets.size
        ? `Provider credential '${keyHashPrefix}' tripped (OPEN) on ${targets.size} model(s) for ${label}.`
        : `Provider credential '${keyHashPrefix}' has no model-credential breakers to trip (unknown provider or no models registered).`,
    };
  }

  /**
   * Manually trip a whole PROVIDER: every tuple of every model it serves
   * (operator takedown of a host — maintenance, billing, a blocked egress).
   * No SUSPECT mark: a manual trip is a temporary takedown with a cooldown.
   */
  public tripProvider(
    providerId: string,
    options?: ManualTripOptions,
    chainPrefixes?: readonly string[]
  ): TripResult {
    this.schedulePersist();
    const cooldownMs = this.manualCooldownMs(options);
    const reason = `Manual trip: ${this.manualReason(options)}`;
    let affected = 0;
    for (const modelId of this.providerModelIds(providerId)) {
      for (const tuple of this.manualTakedownTargets(modelId, providerId, chainPrefixes)) {
        tuple.lastScope = 'provider';
        tuple.breaker.trip(reason, 'MANUAL', cooldownMs, 'breaker.manual', this.manualTripParams(options));
        affected++;
      }
    }
    return {
      tripped: affected > 0,
      affected,
      message: affected
        ? `Provider '${providerId}' tripped (OPEN) on ${affected} tuple(s) for ${CircuitBreakerManager.minutes(cooldownMs)}.`
        : `Provider '${providerId}' has no models or model-credential breakers to trip.`,
    };
  }

  /**
   * Manual (console/REST) trip with explicit scope. `model` is the default
   * scope; `provider_credential`, `model_credential` and `provider` address
   * the other grains. `affected` counts the breakers actually taken down, so a
   * caller can tell a no-op (unknown credential) from a real trip without
   * parsing prose.
   */
  public tripByScope(scope: TripScope, target: ScopeTarget, options?: ManualTripOptions): TripResult {
    if (scope === 'model') {
      if (!target.modelId) {
        return { tripped: false, affected: 0, message: "scope 'model' requires a model." };
      }
      return this.trip(target.modelId, options, target.providerId ?? 'unknown', target.chainPrefixes);
    }
    if (scope === 'model_credential') {
      if (!target.modelId || !target.keyHashPrefix) {
        return { tripped: false, affected: 0, message: "scope 'model_credential' requires both model and credential." };
      }
      return this.tripModelCredential(target.modelId, target.keyHashPrefix, options, target.providerId);
    }
    if (scope === 'provider') {
      if (!target.providerId) {
        return { tripped: false, affected: 0, message: "scope 'provider' requires a provider." };
      }
      return this.tripProvider(target.providerId, options, target.chainPrefixes);
    }
    if (!target.keyHashPrefix) {
      return { tripped: false, affected: 0, message: "scope 'provider_credential' requires a credential (keyHashPrefix)." };
    }
    return this.tripProviderCredential(target.keyHashPrefix, options, target.providerId);
  }

  /**
   * DERIVED model view: the worst-state fold over the model's tuple breakers
   * (OPEN > HALF_OPEN > CLOSED). The model level has no state machine of its
   * own — this fold exists so existing summary consumers (health endpoint,
   * console matrix) keep one row per model. A model with no tuples yet folds
   * to a clean CLOSED snapshot.
   */
  private foldedModelSnapshot(modelId: string): CircuitBreakerSnapshot {
    let worst: { snap: CircuitBreakerSnapshot; scope: TripScope | undefined } | undefined;
    for (const tuple of this.tuples.values()) {
      if (tuple.modelId !== modelId) continue;
      const snap = tuple.breaker.getSnapshot();
      if (!worst || STATE_SEVERITY[snap.state] > STATE_SEVERITY[worst.snap.state]) {
        worst = { snap, scope: tuple.lastScope };
      } else if (snap.state === worst.snap.state && snap.consecutiveFailures > worst.snap.consecutiveFailures) {
        worst = { snap, scope: tuple.lastScope };
      }
    }
    const base: CircuitBreakerSnapshot = {
      modelId,
      provider: this.modelProviders.get(modelId) ?? 'unknown',
      tier: this.modelTiers.get(modelId),
      state: 'CLOSED',
      consecutiveFailures: 0,
      totalRequests: 0,
      totalSuccesses: 0,
      totalFailures: 0,
      remainingCooldownMs: 0,
      currentCooldownMs: 0,
      halfOpenProbes: 0,
      halfOpenSuccesses: 0,
    };
    if (!worst) return base;
    return { ...base, ...worst.snap, modelId, scope: worst.scope };
  }

  public getSnapshot(modelId: string): CircuitBreakerSnapshot | undefined {
    if (!this.modelProviders.has(modelId)) return undefined;
    return this.foldedModelSnapshot(modelId);
  }

  public getAllSnapshots(): CircuitBreakerSnapshot[] {
    return Array.from(this.modelProviders.keys(), (modelId) => this.foldedModelSnapshot(modelId));
  }

  /**
   * Tuple-breaker snapshots — the view a scope-aware console/prober reads.
   * Every snapshot carries `keyHashPrefix` (the chain-less sentinel surfaces
   * as `''`). Model-level rows are the derived fold in `getAllSnapshots()`.
   */
  public snapshotsWithModelCredentials(): CircuitBreakerSnapshot[] {
    return Array.from(this.tuples.values(), (tuple) => ({
      ...tuple.breaker.getSnapshot(),
      keyHashPrefix: tuple.keyHashPrefix,
      scope: tuple.lastScope,
    }));
  }

  /**
   * Tuple-only summary (every snapshot here carries `keyHashPrefix`). The
   * console status payload ships this as `circuitBreakers.modelCredentials` so the
   * guardrails view renders the model-credential layer.
   */
  public getModelCredentialSummary(): CircuitBreakerSummary {
    const snapshots = this.snapshotsWithModelCredentials();
    return {
      object: 'circuit_breaker_summary',
      total: snapshots.length,
      healthy: snapshots.filter(s => s.state === 'CLOSED').length,
      tripped: snapshots.filter(s => s.state === 'OPEN').length,
      halfOpen: snapshots.filter(s => s.state === 'HALF_OPEN').length,
      breakers: snapshots,
    };
  }

  public getSummary(): CircuitBreakerSummary {
    const snapshots = this.getAllSnapshots();
    const healthy = snapshots.filter(s => s.state === 'CLOSED').length;
    const tripped = snapshots.filter(s => s.state === 'OPEN').length;
    const halfOpen = snapshots.filter(s => s.state === 'HALF_OPEN').length;

    return {
      object: 'circuit_breaker_summary',
      total: snapshots.length,
      healthy,
      tripped,
      halfOpen,
      breakers: snapshots,
    };
  }
}
