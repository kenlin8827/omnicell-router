import { peekEnvName } from '../config/env.js';
import { JsonStore } from '../kv/json-store.js';
import {
  CredentialPaths,
  breakerStateFile,
  resolveDefaultPaths,
} from '../opencode/credentials/paths.js';
import {
  BreakerRecord,
  BreakerReasonCode,
  BreakerStateFile,
  CircuitBreakerState,
  ERROR_CATEGORIES,
  BREAKER_REASON_CODES,
  ThrottleObservationRecord,
} from './types.js';

/**
 * Breaker memory on disk.
 *
 * Before this the whole circuit-breaker state machine lived only in process
 * memory: a restart cleared every cooldown, so a gateway could re-hammer an
 * credential still inside its 12h quota cooldown minutes after booting. This
 * store persists the FULL state of every model-credential breaker
 * (`<OCR_HOME>/breaker-state.<env>.json`, per environment so an env switch
 * cannot rewrite the other book-set's memory) and replays it at boot.
 *
 * File doctrines are the CredentialStateStore ones, deliberately: atomic
 * temp+rename 0600 write, load-once where a missing/malformed file is an
 * empty memory (never fatal), and a corrupt-but-present file is renamed
 * aside on the first write instead of being overwritten (cp-dataloss — the
 * file may be the only record of why an credential was parked).
 *
 * Writes are DEBOUNCED: mutations are rare but a failure storm can produce
 * many in a second, and the loss window of a crash is bounded by the debounce
 * (same doctrine as the governance overlay: a brief loss is under-shaping, the
 * next failure re-trips). The production value is config-driven
 * (`circuitBreaker.persistence.debounceMs`, resolved default 1000ms — the boot
 * path passes it to `defaultBreakerStateStore`); the constant below is only the
 * fallback for stores constructed without config (tests, harnesses). A
 * `process.on('exit')` hook calls `flush()` on every cooperative exit path —
 * including `process.exit` (the console's restart route), which never runs
 * signal handlers. Hard kills (taskkill /F, power loss) have no handler at
 * all: there the debounce window is the honest loss bound.
 */

/** Fallback flush debounce for stores built without config (the boot path always passes `persistence.debounceMs`). */
export const DEFAULT_BREAKER_PERSIST_DEBOUNCE_MS = 1000;

export interface BreakerStateStoreDeps {
  /** Injection seam for tests — same CredentialPaths the other stores use. */
  paths?: CredentialPaths;
  debounceMs?: number;
}

const STATES: CircuitBreakerState[] = ['CLOSED', 'OPEN', 'HALF_OPEN'];

/**
 * Trust-boundary validation (cp-boundary): a hand-edited or half-written file
 * must never push NaN/timewarp values into a live state machine. Invalid
 * records are dropped; invalid scalars inside an otherwise sane record fall
 * back to their zero value.
 */
function sanitizeRecord(raw: unknown): BreakerRecord | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.modelId !== 'string' || !r.modelId) return null;
  if (typeof r.provider !== 'string' || !r.provider) return null;
  if (!STATES.includes(r.state as CircuitBreakerState)) return null;
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0);
  const rec: BreakerRecord = {
    modelId: r.modelId,
    provider: r.provider,
    state: r.state as CircuitBreakerState,
    consecutiveFailures: num(r.consecutiveFailures),
    totalRequests: num(r.totalRequests),
    totalSuccesses: num(r.totalSuccesses),
    totalFailures: num(r.totalFailures),
    lastFailureTime: num(r.lastFailureTime),
    lastSuccessTime: num(r.lastSuccessTime),
    trippedAt: num(r.trippedAt),
    cooldownUntil: num(r.cooldownUntil),
    currentCooldownMs: num(r.currentCooldownMs),
    halfOpenProbes: num(r.halfOpenProbes),
    halfOpenSuccesses: num(r.halfOpenSuccesses),
    halfOpenEnteredAt: num(r.halfOpenEnteredAt),
    outcomeWindow: Array.isArray(r.outcomeWindow) ? r.outcomeWindow.filter(v => v === true || v === false) : [],
  };
  // `''` (the chain-less SENTINEL prefix) is a real key — the string-typed
  // check is the guard, never truthiness, or a chain-less provider's whole
  // breaker memory vanishes on every restart.
  if (typeof r.keyHashPrefix === 'string') rec.keyHashPrefix = r.keyHashPrefix;
  if (r.tier === 'lite' || r.tier === 'plus' || r.tier === 'pro' || r.tier === 'ultra') rec.tier = r.tier;
  if (typeof r.reason === 'string') rec.reason = r.reason;
  // Reason vocabulary is closed at the boundary: a hand-edited file cannot
  // inject arbitrary strings into the live record (the console renders
  // unknown codes via formatReason's fallback anyway — dropping is lossless).
  if (typeof r.reasonCode === 'string' && (BREAKER_REASON_CODES as readonly string[]).includes(r.reasonCode)) {
    rec.reasonCode = r.reasonCode as BreakerReasonCode;
  }
  if (r.reasonParams && typeof r.reasonParams === 'object') {
    // The contract is a flat map of primitives; nested/oversized objects from
    // a hand-edited file would render as [object Object] and ride along on
    // every subsequent save — filter to primitives, drop the rest.
    const clean: Record<string, string | number | boolean> = {};
    for (const [k, v] of Object.entries(r.reasonParams as Record<string, unknown>)) {
      if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') clean[k] = v;
    }
    if (Object.keys(clean).length) rec.reasonParams = clean as BreakerRecord['reasonParams'];
  }
  // Scope label: closed four-value vocabulary (accepts historical `'pair'` and
  // `'credential'` as read-only input aliases for `'model_credential'` and
  // `'provider_credential'`). Anything else drops losslessly.
  if (r.scope === 'pair') rec.scope = 'model_credential';
  else if (r.scope === 'credential') rec.scope = 'provider_credential';
  else if (r.scope === 'model_credential' || r.scope === 'provider_credential' || r.scope === 'model' || r.scope === 'provider') {
    rec.scope = r.scope;
  }
  if (typeof r.category === 'string' && (ERROR_CATEGORIES as readonly string[]).includes(r.category)) {
    rec.category = r.category as BreakerRecord['category'];
  }
  return rec;
}

function sanitizeThrottleObservations(raw: unknown): ThrottleObservationRecord[] {
  if (!Array.isArray(raw)) return [];
  const out: ThrottleObservationRecord[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const r = item as Record<string, unknown>;
    if (typeof r.provider !== 'string' || !r.provider) continue;
    if (typeof r.keyHashPrefix !== 'string') continue;
    if (typeof r.modelId !== 'string' || !r.modelId) continue;
    if (typeof r.atMs !== 'number' || !Number.isFinite(r.atMs) || r.atMs < 0) continue;
    out.push({ provider: r.provider, keyHashPrefix: r.keyHashPrefix, modelId: r.modelId, atMs: r.atMs });
  }
  return out;
}

export class BreakerStateStore {
  private readonly debounceMs: number;
  private readonly doc: JsonStore;
  private loaded = false;
  private file: BreakerStateFile | null = null;

  constructor(deps: BreakerStateStoreDeps = {}) {
    this.debounceMs = deps.debounceMs ?? DEFAULT_BREAKER_PERSIST_DEBOUNCE_MS;
    this.doc = new JsonStore({
      // Lazy: OCR_HOME + the environment suffix are resolved at first touch.
      filePath: () => breakerStateFile(deps.paths ?? resolveDefaultPaths(), peekEnvName()),
      debounceMs: this.debounceMs,
      logTag: '[resilience] breaker memory',
    });
  }

  /** Where the memory lives — log/diagnostic surface, never a secret. */
  public get filePath(): string {
    return this.doc.filePath;
  }

  /** Load-once; a missing or malformed file is empty memory (never fatal). */
  public load(): BreakerStateFile | null {
    if (this.loaded) return this.file;
    this.loaded = true;
    const outcome = this.doc.load((parsed) => {
      if (typeof parsed !== 'object' || parsed === null) return null;
      const raw = parsed as Record<string, unknown>;
      if ((raw.version === 2 || raw.version === 3) && Array.isArray(raw.breakers)) {
        return {
          savedAt: raw.savedAt,
          records: raw.breakers as unknown[],
          observations: raw.version === 3 ? raw.throttleObservations : undefined,
        };
      }
      // Read-only backward compatibility for version 1 files (`pairs[]`).
      if (raw.version === 1 && Array.isArray(raw.pairs)) {
        return { savedAt: raw.savedAt, records: raw.pairs as unknown[] };
      }
      return null;
    });
    if (outcome.status !== 'ok') return null;
    const breakers = outcome.value.records
      .map(sanitizeRecord)
      .filter((r): r is BreakerRecord => r !== null && r.keyHashPrefix !== undefined);
    this.file = {
      version: 3,
      savedAt: typeof outcome.value.savedAt === 'number' && Number.isFinite(outcome.value.savedAt) ? outcome.value.savedAt : 0,
      breakers,
      throttleObservations: sanitizeThrottleObservations(
        'observations' in outcome.value ? outcome.value.observations : undefined
      ),
    };
    return this.file;
  }

  /**
   * Coalesce saves: the FIRST mutation starts a debounce timer, later ones just
   * replace the snapshot thunk. The thunk is evaluated at flush time, so the
   * written file always reflects the state machine's latest truth.
   *
   * A failed write re-arms the snapshot (see `JsonStore.flush`): the failure may
   * be transient (AV holding the rename target, a momentary ENOSPC), and
   * dropping it would make the next shutdown flush a no-op with a manual trip
   * permanently lost. The gateway keeps running on in-memory breakers.
   */
  public requestSave(build: () => BreakerStateFile): void {
    this.doc.requestSave(build);
  }

  /** Write any pending snapshot NOW (shutdown hook; debounce fires this too). */
  public flush(): void {
    this.doc.flush();
  }

  /** Test seam: drop any pending snapshot/timer without writing. */
  public cancelPendingForTests(): void {
    this.doc.cancelPending();
  }
}

// ---------------------------------------------------------------------------
// Process-wide default (the boot path uses it; tests inject their own store).
// ---------------------------------------------------------------------------

let defaultStore: BreakerStateStore | null = null;

/**
 * The process-wide store the boot path attaches (paths resolved from the real
 * environment at first touch; the production debounce comes from
 * `circuitBreaker.persistence.debounceMs`, passed here by the boot path).
 * Anything with an injected `CredentialPaths` — every test — constructs its
 * own `BreakerStateStore` instead.
 */
export function defaultBreakerStateStore(deps: BreakerStateStoreDeps = {}): BreakerStateStore {
  if (!defaultStore) defaultStore = new BreakerStateStore(deps);
  return defaultStore;
}

/** Test seam: drop the memoized default so the next access re-reads env. */
export function resetBreakerStateStoreForTests(): void {
  if (defaultStore) defaultStore.cancelPendingForTests();
  defaultStore = null;
}
