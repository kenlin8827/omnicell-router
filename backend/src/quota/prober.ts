import type { RouterConfig } from '../config/types.js';
import { isMachineLoginValue, keyHashPrefix } from '../opencode/credentials/types.js';
import { CLI_LOGIN_QUOTA_PREFIX } from './cli-login.js';
import { buildEffectivePlan, probeCredential, clampTtl, type EffectiveQuotaPlan, type QuotaTarget } from './engine.js';
import { getQuotaStore, providerCredentialKey } from './store.js';
import { getProviderTakedownStore } from '../providers/provider-takedown.js';
import { clampProbeIntervalMs } from '../utils/probe-interval.js';
import { DEFAULT_QUOTA_CACHE_TTL_MS, DEFAULT_QUOTA_PROBE_INTERVAL_MS } from '../config/defaults.js';
import { quotaCoverageGeneration } from './coverage-generation.js';

/**
 * Due-based quota scheduler, shaped after
 * resilience/health-prober.ts (the due-decision/execution split is borrowed
 * as an IDEA, the code is original): a fixed tick plans which credentials are due
 * and runs them inside one in-flight guard, with jitter so a fleet of
 * credentials never stamps the same upstream endpoint at the same second.
 *
 * Activation follows credentials (the coverage principle): a credential is a
 * candidate whenever its provider has an effective entry (built-in L-b/L-c or
 * config L-d) AND the credential exists — the registry chain entry when the
 * provider carries a chain, the inference-baked key otherwise (the same
 * single-credential degeneracy the ratelimit subject uses). No credential-pool
 * snapshot ever gates coverage.
 *
 * 429 handling is ENGINE-LEVEL PER PROVIDER (never per entry): a 429 pauses the
 * probing of the provider that answered it, with exponential backoff — quota
 * endpoints belong to one vendor, and a capped answer from one vendor must not
 * stall every other vendor's sync.
 *
 * Probe failure is never a quota failure: the previous snapshot is kept and
 * marked stale (via the store), no breaker record, no SUSPECT, no takedown.
 * The declared cap only displays; routing gating is explicitly out of scope
 * (a stale config must not evict a healthy credential).
 */

export interface QuotaProbeTarget {
  providerId: string;
  keyHashPrefix: string;
  /** Raw key — in-process only (the credential store's consumer contract). */
  key: string;
}

export interface QuotaRegistryView {
  /** Credential chains (chain entries carry prefix + raw key + label). */
  getCredentialChain(name: string): { keyHashPrefix: string; key: string }[] | undefined;
  /** Provider config-baked inference key (chain-less degeneracy). */
  getProviderApiKey(name: string): string | undefined;
  /** Provider inference baseURL — the L-d origin containment anchor. */
  getProviderBaseUrl(name: string): string | undefined;
  /**
   * The bound credential store's door (ADR-0009 §1 — activation follows the
   * CREDENTIALS, never the routing model registry): every credential the store
   * holds for `name`, regardless of whether the provider has a registered
   * model. Model registration is a routing concern; a provider whose model
   * list is still empty may still hold keys, and those keys must activate quota
   * probing. Optional so registry-only consumers (tests, mock boot) stay
   * valid — the chain/baked fallbacks below then apply.
   */
  listStoredCredentials?(name: string): { keyHashPrefix: string; key: string }[];
  /**
   * `'none'` is among the plugin's declared methods: this provider may run on the
   * login the plugin owns, so quota carries a machine-login row — beside the OCR
   * keys when the plugin also declares a key door, in place of them when it does
   * not. See `credentiallessOnly`. The row activates only once the operator CLAIMED the
   * login (the machine-login row the connect door writes into the bound store);
   * a loaded plugin alone is a capability, not a credential.
   */
  credentialless?(name: string): boolean;
  /** The plugin declares ONLY `none` — a stored OCR key means nothing to it, so
   *  a claimed machine login is that provider's only quota row. */
  credentiallessOnly?(name: string): boolean;
}

/** Outcome of one manual refresh (the console button). */
export interface QuotaRefreshReport {
  /** Credentials whose probe ran to completion before the request answered. */
  probed: number;
  /** Credentials the budget (or a mid-cycle 429) left due for the next tick. */
  pending: number;
  /** A 429 arrived mid-cycle — that provider's 429 gate is now active. */
  rateLimited: boolean;
  /** The live kill switch (`quota.enabled: false`) refused the cycle. */
  disabled: boolean;
  /** Another cycle (timer tick or a second refresh) held the slot past the
   *  request budget — nothing was probed, the answer is honest, not a hang. */
  busy: boolean;
  /** A refresh for this scope already ran inside the cooldown window: nothing
   *  was probed and the stored snapshot is as fresh as a repeat would make it.
   *  Present only when true (an ordinary report omits the key). */
  cooldown?: boolean;
  /** When the cooldown expires (epoch ms), rides with `cooldown`. */
  nextAllowedAt?: number;
}

/** Per-credential scheduling state — deliberately tiny (no result caching here). */
interface CredentialProbeState {
  nextDueAtMs: number;
  consecutiveFailures: number;
}

/** Fraction of the TTL randomized per due date (spread, never a stampede). */
const JITTER_FRACTION = 0.15;
/** Per-provider 429 backoff: base, factor, ceiling. */
const RATE_LIMIT_BACKOFF_BASE_MS = 5 * 60_000;
const RATE_LIMIT_BACKOFF_CEILING_MS = 3 * 3_600_000;
/** Per-credential failure backoff before a retry is scheduled (capped, < TTL). */
const FAILURE_RETRY_BASE_MS = 10 * 60_000;
/** Manual refresh: total wall-clock budget for one request (bounded on
 *  purpose — the console awaits the result, so never a second scheduler).
 *  Invariant: the per-probe timeout below stays well under this budget, so a
 *  dead endpoint can never consume the whole request. */
const REFRESH_BUDGET_MS = 12_000;
/** Manual refresh: per-probe HTTP timeout (the tick path keeps the engine's
 *  10 s default; the request budget must never be eaten by one dead endpoint). */
const REFRESH_PROBE_TIMEOUT_MS = 8_000;
/** Manual refresh cooldown, per scope. A second click inside the window answers
 *  from the snapshot instead of re-probing: the numbers cannot have moved far
 *  enough to be worth another upstream call, and the button must never become
 *  a hammer (a script looping on the route would otherwise poll every credential at
 *  request speed — the exact abuse the tick's due dates exist to prevent).
 *  A per-credential refresh cools only its own credential; the whole-schedule refresh cools
 *  the global slot. */
const MANUAL_REFRESH_COOLDOWN_MS = 30_000;

export interface QuotaProberDeps {
  registry: QuotaRegistryView;
  config: () => RouterConfig;
  intervalMs?: number;
  /** Test seam — plan() resolves credentials through this, run() fetches through it. */
  fetchImpl?: typeof fetch;
  now?: () => number;
  /** L-e plugin layer (ADR-0009 §5): candidate ids + the quotaCheck
   *  capability lookup. Omitted = no plugin quota coverage. */
  pluginLayer?: Parameters<typeof buildEffectivePlan>[2];
}

export class QuotaProber {
  private readonly registry: QuotaRegistryView;
  private readonly configFn: () => RouterConfig;
  private readonly intervalMs: number;
  private readonly fetchImpl?: typeof fetch;
  private readonly nowFn: () => number;
  private readonly pluginLayer: QuotaProberDeps['pluginLayer'];

  private timer: NodeJS.Timeout | null = null;
  /** The one in-flight cycle — the timer tick and a manual refresh share it. */
  private current: Promise<unknown> | null = null;
  private plan: EffectiveQuotaPlan;
  /** Coverage-input stamp the cached plan was built from (see `currentPlan`). */
  private planGeneration: number;
  /** Provider-credential key (`provider#prefix`) -> scheduling state. */
  private state = new Map<string, CredentialProbeState>();
  /** Per-provider 429 gate: providerId -> { streak, untilMs }. Scheduling state
   *  is engine-level, but the 429 evidence is not — a vendor capping one account
   *  says nothing about another vendor's quota endpoint, so the gate is keyed by
   *  the provider that actually answered 429. */
  private rateLimitGates = new Map<string, { streak: number; untilMs: number }>();
  /** Scope key (`*` or `provider#prefix`) -> epoch ms a manual refresh is next
   *  allowed. Cleared by `resetScheduling` (tests / config reload storms). */
  private readonly refreshCooldownUntil = new Map<string, number>();

  constructor(deps: QuotaProberDeps) {
    this.registry = deps.registry;
    this.configFn = deps.config;
    this.intervalMs =
      deps.intervalMs ?? clampProbeIntervalMs(deps.config().quota?.intervalMs ?? DEFAULT_QUOTA_PROBE_INTERVAL_MS);
    this.fetchImpl = deps.fetchImpl;
    this.nowFn = deps.now ?? Date.now;
    this.pluginLayer = deps.pluginLayer;
    this.plan = this.buildPlan();
    this.planGeneration = quotaCoverageGeneration();
  }

  /** Rebuild the effective entry set (boot + every config save hot path). */
  public reloadConfig(): void {
    this.plan = this.buildPlan();
    this.planGeneration = quotaCoverageGeneration();
  }

  private buildPlan(): EffectiveQuotaPlan {
    const cfg = this.configFn();
    return buildEffectivePlan(
      cfg.quotaProbes,
      (pid) => this.registry.getProviderBaseUrl(pid),
      this.pluginLayer
    );
  }

  /**
   * The plan, rebuilt on first read after a coverage-input commit.
   *
   * The effective plan is a JOIN of three mutable universes (built-in table,
   * operator config, loaded plugins + the provider defs that resolve a
   * provider id to a wire), and the last two keep changing after boot: a
   * plugin installed / reloaded / enabled in-process, or a provider-def
   * mutation, commits a new universe. `reloadConfig` cannot be the only
   * rebuild point for those — it is called by the config-save seams, which
   * know nothing about a plugin swap — so the commit points PUSH a generation
   * stamp (`quota/coverage-generation.ts`) and the readers below rebuild here.
   *
   * Lazy on purpose: a rebuild runs per console read / per tick, never from
   * the middle of a plugin registry swap (an in-flight probe would otherwise
   * observe a half-committed plugin set).
   */
  private currentPlan(): EffectiveQuotaPlan {
    const generation = quotaCoverageGeneration();
    if (generation !== this.planGeneration) {
      this.plan = this.buildPlan();
      this.planGeneration = generation;
    }
    return this.plan;
  }

  /**
   * Entries rejected at load (validation failures) — console surfaces them.
   */
  public getRejectedEntries(): { id: string; error: string }[] {
    return this.currentPlan().rejected;
  }

  public start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      this.tick().catch((err) => {
        // Background probe cycles never schedule a retry from here — the next tick
        // comes on its own schedule. But a crash must not be invisible: this is
        // the ONE line that proves the cycle ran, and a silently dead prober
        // looks exactly like a vendor that never answers.
        console.warn(`[quota] probe cycle failed: ${err instanceof Error ? `${err.name}: ${err.message}${err.cause instanceof Error ? ` (${err.cause.message})` : ''}` : String(err)}`);
      });
    }, this.intervalMs);
    this.timer.unref?.();
  }

  public stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /**
   * Decide this tick's probes WITHOUT executing or activating anything (the
   * health-prober split: plan is pure and assertable; activating happens in
   * runOne, so inspecting a plan never consumes a schedule slot). Honors:
   * each provider's own 429 gate (enforced in `dueCredentials`), per-credential due dates,
   * and a small per-tick cap (never probe the world all at once).
   */
  public planProbes(now: number = this.nowFn()): QuotaProbeTarget[] {
    if (this.probingDisabled()) return [];
    return this.dueCredentials(now).slice(0, QuotaProber.MAX_PER_TICK);
  }

  /**
   * Due credentials in plan order, uncapped (the manual-refresh path uses this —
   * a human asking for fresh numbers gets all of them, not the tick slice).
   * First sighting (no state) is always due: activation follows credentials
   * (the coverage principle). `scope` narrows to ONE credential.
   */
  private dueCredentials(
    now: number,
    scope?: { providerId?: string; keyHashPrefix?: string }
  ): QuotaProbeTarget[] {
    const out: QuotaProbeTarget[] = [];
    for (const providerId of this.currentPlan().byProvider.keys()) {
      if (scope?.providerId && providerId !== scope.providerId) continue;
      // A provider whose quota endpoint answered 429 sits out its own backoff
      // window; providers that did not answer keep probing on their cadence.
      if (now < (this.rateLimitGates.get(providerId)?.untilMs ?? 0)) continue;
      for (const cred of this.credentialsOf(providerId)) {
        if (scope?.keyHashPrefix && cred.keyHashPrefix !== scope.keyHashPrefix) continue;
        const st = this.state.get(providerCredentialKey(providerId, cred.keyHashPrefix));
        if (st && now < st.nextDueAtMs) continue;
        out.push(cred);
      }
    }
    return out;
  }

  /** Whether a manual refresh scope is fully inside an open 429 gate: a scoped
   *  refresh answers to that provider's gate, a whole-schedule refresh only
   *  when every scheduled provider is gated. */
  private refreshGated(providerId: string | undefined, now: number): boolean {
    if (providerId !== undefined) return now < (this.rateLimitGates.get(providerId)?.untilMs ?? 0);
    // Only providers that actually hold credentials count as scheduled —
    // the effective plan covers every built-in provider regardless of whether
    // the operator connected one, and an unconnected provider can never be
    // gated (its gate would otherwise keep the whole refresh open forever).
    const scheduled = [...this.currentPlan().byProvider.keys()].filter((pid) => this.credentialsOf(pid).length > 0);
    if (scheduled.length === 0) return false;
    return scheduled.every((pid) => now < (this.rateLimitGates.get(pid)?.untilMs ?? 0));
  }

  /** Kill switch honored live, not only at boot: saving quota.enabled:false
   *  must stop outbound probing without a restart (and true must resume it). */
  private probingDisabled(): boolean {
    return this.configFn().quota?.enabled === false;
  }

  private static readonly MAX_PER_TICK = 6;

  /** Resolve one provider's credentials: the bound store first (the
   *  activation source — model registration is deliberately NOT consulted),
   *  then the registry chain, then the config-baked inference key (chain-less
   *  degeneracy). The machine login follows the same principle with one twist:
   *  it exists in the store only as the MARKER row the connect door writes, so
   *  that row's presence — not the loaded plugin — is what activates the row. */
  private credentialsOf(providerId: string): QuotaProbeTarget[] {
    // Operator takedown removes the provider from routing and from quota
    // tracking: no upstream quota request is sent while it is disabled, and
    // its scheduler rows vanish from every console surface until re-enabled.
    if (getProviderTakedownStore().isDisabled(providerId)) return [];
    const hasMachineLogin = (this.registry.listStoredCredentials?.(providerId) ?? []).some((c) =>
      isMachineLoginValue(c.key)
    );
    // One machine login is one account, and one the operator must CLAIM (the
    // machine-login row the connect door writes) before it is monitored: a loaded
    // plugin alone activates nothing. A plugin that ignores OCR credentials entirely
    // keeps that login as its only row; a plugin with two doors adds it beside
    // the credentials, because both really are separate accounts.
    if (this.registry.credentiallessOnly?.(providerId)) {
      return hasMachineLogin ? [{ providerId, keyHashPrefix: CLI_LOGIN_QUOTA_PREFIX, key: '' }] : [];
    }
    const machine: QuotaProbeTarget[] = this.registry.credentialless?.(providerId) && hasMachineLogin
      ? [{ providerId, keyHashPrefix: CLI_LOGIN_QUOTA_PREFIX, key: '' }]
      : [];
    // A stored machine-login row is the SAME account as `machine` above: it must not
    // become a second row, and its value is a marker rather than a token to probe.
    const real = <T extends { key: string }>(rows: readonly T[] | undefined): T[] =>
      (rows ?? []).filter((row) => !isMachineLoginValue(row.key));
    const stored = real(this.registry.listStoredCredentials?.(providerId));
    if (stored.length > 0) {
      return [...machine, ...stored.map((c) => ({ providerId, keyHashPrefix: c.keyHashPrefix, key: c.key }))];
    }
    const chain = real(this.registry.getCredentialChain(providerId));
    if (chain.length > 0) {
      return [...machine, ...chain.map((c) => ({ providerId, keyHashPrefix: c.keyHashPrefix, key: c.key }))];
    }
    const baked = this.registry.getProviderApiKey(providerId);
    if (baked && !isMachineLoginValue(baked)) {
      return [...machine, { providerId, keyHashPrefix: keyHashPrefix(baked), key: baked }];
    }
    return machine;
  }

  /** Plan + run one cycle (the entry point the timer calls; also testable). */
  public async tick(now: number = this.nowFn()): Promise<{ probed: number }> {
    // A running cycle owns the slot: this tick SKIPS (never queues) — due
    // state survives, so the next tick re-plans it; queueing would only pile
    // up ticks behind a slow cycle.
    if (this.current) return { probed: 0 };
    const release = this.claim();
    try {
      const candidates = this.planProbes(now);
      let probed = 0;
      for (const cred of candidates) {
        const iterNow = this.nowFn();
        // A 429 on an earlier key of this provider in the same tick gates the
        // remaining keys immediately instead of escalating streak 1→N in one tick.
        if (iterNow < (this.rateLimitGates.get(cred.providerId)?.untilMs ?? 0)) continue;
        await this.runOne(cred, iterNow);
        probed++;
      }
      return { probed };
    } finally {
      release();
    }
  }

  private async runOne(
    cred: QuotaProbeTarget,
    now: number,
    timeoutMs?: number
  ): Promise<{ rateLimited: boolean }> {
    const target = this.currentPlan().byProvider.get(cred.providerId);
    if (!target) return { rateLimited: false };
    const key = providerCredentialKey(cred.providerId, cred.keyHashPrefix);
    const result = await probeCredential(target, {
      providerId: cred.providerId,
      key: cred.key,
      prefix: cred.keyHashPrefix,
      fetchImpl: this.fetchImpl,
      now: this.nowFn,
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    });

    if (result.rateLimited) {
      // PER-PROVIDER backoff: the provider whose quota endpoint capped us sits
      // out an exponential, capped window (or its stated Retry-After when longer,
      // clamped by the ceiling); every other provider keeps its own cadence.
      const streak = (this.rateLimitGates.get(cred.providerId)?.streak ?? 0) + 1;
      const expBackoff = Math.min(
        RATE_LIMIT_BACKOFF_BASE_MS * 2 ** (streak - 1),
        RATE_LIMIT_BACKOFF_CEILING_MS
      );
      const raMs =
        result.retryAfterSeconds !== undefined
          ? Math.min(result.retryAfterSeconds * 1000, RATE_LIMIT_BACKOFF_CEILING_MS)
          : 0;
      const backoff = Math.max(expBackoff, raMs);
      this.rateLimitGates.set(cred.providerId, { streak, untilMs: now + backoff });
    } else if (result.outcome.ok) {
      // A successful probe retires that provider's 429 streak and gate.
      this.rateLimitGates.delete(cred.providerId);
      const ttl = target.kind === 'dsl' ? clampTtl(target.entry.cacheTtlMs) : DEFAULT_QUOTA_CACHE_TTL_MS;
      // Set the next due date with jitter (spread, never a stampede).
      const jitter = 1 + (Math.random() * 2 - 1) * JITTER_FRACTION;
      this.state.set(key, { nextDueAtMs: now + Math.round(ttl * jitter), consecutiveFailures: 0 });
    } else {
      const st = this.state.get(key) ?? { nextDueAtMs: 0, consecutiveFailures: 0 };
      const failures = st.consecutiveFailures + 1;
      const ttl = target.kind === 'dsl' ? clampTtl(target.entry.cacheTtlMs) : DEFAULT_QUOTA_CACHE_TTL_MS;
      const retry = Math.min(FAILURE_RETRY_BASE_MS * 2 ** Math.min(6, failures - 1), ttl);
      this.state.set(key, { nextDueAtMs: now + retry, consecutiveFailures: failures });
      // Probe failure ≠ quota failure: NO breaker record, NO suspect, NO
      // takedown. staleness lives entirely in the snapshot store.
    }
    return { rateLimited: result.rateLimited };
  }

  /** Test seam: the 429 gate — the named provider's, or the latest across all
   *  providers when omitted. */
  public getRateLimitedUntil(providerId?: string): number {
    if (providerId !== undefined) return this.rateLimitGates.get(providerId)?.untilMs ?? 0;
    let latest = 0;
    for (const gate of this.rateLimitGates.values()) if (gate.untilMs > latest) latest = gate.untilMs;
    return latest;
  }

  /** Force one provider credential due now (console "refresh quota" button). */
  public invalidateCredential(providerId: string, keyHashPrefix: string): void {
    this.state.delete(providerCredentialKey(providerId, keyHashPrefix));
  }

  /** Full reset of scheduling state (tests + config reload storms — note it
   *  also clears the 429 gates; a manual refresh deliberately does NOT). */
  public resetScheduling(): void {
    this.state.clear();
    this.rateLimitGates.clear();
    this.refreshCooldownUntil.clear();
  }

  /**
   * Console "refresh now": take the cycle slot, invalidate, then run ONE
   * bounded probe cycle INSIDE the request so the caller can re-read fresh
   * numbers the moment it resolves (the page awaits this, then GETs the
   * snapshot). The interval tick and its due-based cadence are untouched —
   * this only front-loads a cycle a human explicitly asked for, and the timer
   * is never restarted (due dates, not tick phase, express the cadence).
   *
   * Concurrency: the slot is exclusive with the timer's tick and with any
   * other manual refresh. Waiting for a busy slot is BOUNDED by the request
   * budget — a refresh must always answer, so a slot that stays busy past the
   * budget returns `busy` instead of hanging the HTTP request.
   *
   * Bounded on purpose (a manual refresh is not a second scheduler): a total
   * wall-clock budget plus a per-probe timeout; credentials the budget cannot reach
   * stay due for the next tick. The 429 rule still wins — an active gate on the
   * refreshed provider refuses the cycle, and a mid-cycle 429 stops probing
   * that provider instead of hammering its quota endpoint again (other
   * providers in the same refresh still probe).
   *
   * Cooldown: a scope that WAS probed by a manual refresh inside
   * `MANUAL_REFRESH_COOLDOWN_MS` answers `cooldown` from the snapshot instead of
   * probing again. Without it the button is an unbounded upstream poller (a
   * script or a stuck click loop would call every credential at request speed);
   * with it, the only way to exceed the tick's own cadence is at most one extra
   * cycle per window. A `disabled`/`rateLimited`/`busy` answer never activates the
   * cooldown, because nothing was probed.
   */
  public async refreshNow(
    opts: { providerId?: string; keyHashPrefix?: string; budgetMs?: number } = {}
  ): Promise<QuotaRefreshReport> {
    const scopeKey = opts.providerId
      ? opts.keyHashPrefix
        ? providerCredentialKey(opts.providerId, opts.keyHashPrefix)
        : opts.providerId
      : '*';
    const deadline = this.nowFn() + (opts.budgetMs ?? REFRESH_BUDGET_MS);
    const release = await this.tryClaim(deadline);
    if (!release) return { probed: 0, pending: 0, rateLimited: false, disabled: false, busy: true };
    try {
      // Refusals come FIRST, before any invalidation: a refresh that answers
      // `disabled` or `rateLimited` probed nothing, so it must not rewrite the
      // schedule either (clearing due dates there would dump the whole plan
      // onto the next tick at once).
      if (this.probingDisabled()) return { probed: 0, pending: 0, rateLimited: false, disabled: true, busy: false };
      const now = this.nowFn();
      // A manual refresh is gated the same way a tick is: a scoped refresh is
      // refused while THAT provider's 429 window is open; a whole-schedule
      // refresh is refused only when every scheduled provider is gated.
      if (this.refreshGated(opts.providerId, now)) {
        return { probed: 0, pending: 0, rateLimited: true, disabled: false, busy: false };
      }
      const cooldownUntil = this.refreshCooldownUntil.get(scopeKey) ?? 0;
      if (now < cooldownUntil) {
        return {
          probed: 0,
          pending: 0,
          rateLimited: false,
          disabled: false,
          busy: false,
          cooldown: true,
          nextAllowedAt: cooldownUntil,
        };
      }

      // Invalidate only once the slot is OURS: doing it under a running cycle
      // would let that cycle reset due dates on top of the reset. Due dates
      // only — an active 429 gate must survive a human pressing refresh
      // (clearing it here would defeat the anti-hammer rule above). Do not
      // clear due state for providers that are currently 429-gated.
      let skippedGated = false;
      if (opts.providerId && opts.keyHashPrefix) {
        this.invalidateCredential(opts.providerId, opts.keyHashPrefix);
      } else if (opts.providerId) {
        const prefix = `${opts.providerId}#`;
        for (const k of [...this.state.keys()]) {
          if (k.startsWith(prefix)) this.state.delete(k);
        }
      } else {
        for (const providerId of this.currentPlan().byProvider.keys()) {
          if (now < (this.rateLimitGates.get(providerId)?.untilMs ?? 0)) {
            if (this.credentialsOf(providerId).length > 0) skippedGated = true;
            continue;
          }
          const prefix = `${providerId}#`;
          for (const k of [...this.state.keys()]) {
            if (k.startsWith(prefix)) this.state.delete(k);
          }
        }
      }

      const scope = opts.providerId
        ? opts.keyHashPrefix
          ? { providerId: opts.providerId, keyHashPrefix: opts.keyHashPrefix }
          : { providerId: opts.providerId }
        : undefined;
      const candidates = this.dueCredentials(now, scope);
      // Set the cooldown BEFORE the probes: a cycle that fails halfway still
      // performed upstream work, and re-clicking must not repeat it. The 429
      // path is stricter anyway (a provider gate outlives this window).
      this.refreshCooldownUntil.set(scopeKey, now + MANUAL_REFRESH_COOLDOWN_MS);
      const report = await this.runManualCycle(candidates, deadline);
      if (skippedGated) report.rateLimited = true;
      return report;
    } finally {
      release();
    }
  }

  private async runManualCycle(
    candidates: QuotaProbeTarget[],
    deadline: number
  ): Promise<QuotaRefreshReport> {
    // `probed` counts ATTEMPTS (a failed probe keeps its previous snapshot and
    // is still an attempt). The internal counter keeps this name; user-facing
    // quota text renders "sync" (ADR-0009).
    let probed = 0;
    let pending = candidates.length;
    let rateLimited = false;
    for (const cred of candidates) {
      const now = this.nowFn();
      const remaining = deadline - now;
      if (remaining <= 0) break;
      // A 429 mid-cycle gated THIS provider: its remaining credentials stay due for
      // the next tick (never hammered inside the same cycle), while other
      // providers in the same refresh still get their probe.
      if (now < (this.rateLimitGates.get(cred.providerId)?.untilMs ?? 0)) {
        rateLimited = true;
        continue;
      }
      const res = await this.runOne(cred, now, Math.min(REFRESH_PROBE_TIMEOUT_MS, remaining));
      probed++;
      pending--;
      if (res.rateLimited) rateLimited = true;
    }
    return { probed, pending: Math.max(0, pending), rateLimited, disabled: false, busy: false };
  }

  /**
   * Claim the one cycle slot, waiting for a busy one NO LONGER than `deadline`.
   * Returns the release function, or null when the slot stayed busy past the
   * deadline (the caller answers `busy` instead of hanging).
   *
   * The wait-then-claim is atomic: the claim happens synchronously after the
   * last `while` check, so two waiters can never both claim (the loser loops
   * and sees the winner's gate).
   */
  private async tryClaim(deadline: number): Promise<(() => void) | null> {
    while (this.current) {
      const remaining = deadline - this.nowFn();
      if (remaining <= 0) return null;
      const idle = await new Promise<boolean>((resolve) => {
        // `done` clears the bound timer on the early (cycle-finished) path;
        // `unref` keeps the handle from holding the process open either way.
        let timer: NodeJS.Timeout | undefined;
        const done = (v: boolean) => {
          if (timer) clearTimeout(timer);
          resolve(v);
        };
        timer = setTimeout(() => done(false), remaining);
        timer.unref?.();
        // A failed previous cycle still frees the slot.
        this.current!.then(() => done(true), () => done(true));
      });
      if (!idle) return null;
    }
    return this.claim();
  }

  /** Synchronous claim (the caller has already checked the slot is free). */
  private claim(): () => void {
    let open!: () => void;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    this.current = gate;
    return () => {
      if (this.current === gate) this.current = null;
      open();
    };
  }

  /** Read-only view of the live plan (console coverage panel). */
  public getPlan(): EffectiveQuotaPlan {
    return this.currentPlan();
  }

  /** Latest stored snapshot for a provider credential (console badge join). */
  public getSnapshot(providerId: string, keyHashPrefix: string) {
    return getQuotaStore().get(providerId, keyHashPrefix);
  }

  public getTtlFor(providerId: string): number | undefined {
    if (getProviderTakedownStore().isDisabled(providerId)) return undefined;
    const target: QuotaTarget | undefined = this.currentPlan().byProvider.get(providerId);
    if (!target) return undefined;
    return target.kind === 'dsl' ? clampTtl(target.entry.cacheTtlMs) : DEFAULT_QUOTA_CACHE_TTL_MS;
  }
}

// ─── Singleton ───────────────────────────────────────────────────────────────
// Boot creates exactly one prober (server wiring); tests instantiate their
// own. The accessor exists because the console routes join badge state
// without threading the instance through the route factory.

let instance: QuotaProber | undefined;

export function getQuotaProber(): QuotaProber | undefined {
  return instance;
}

export function setQuotaProber(next?: QuotaProber): QuotaProber | undefined {
  const previous = instance;
  instance = next;
  return previous;
}
