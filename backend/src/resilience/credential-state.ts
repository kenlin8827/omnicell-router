import {
  CredentialPaths,
  resolveDefaultPaths,
  suspectCredentialsFile,
} from '../opencode/credentials/paths.js';
import { JsonStore } from '../kv/json-store.js';

/**
 * The SUSPECT credential flag store.
 *
 * SUSPECT is ADMINISTRATIVE state, not breaker state: a confirmed-bad
 * credential (401 after refresh attempts) is marked suspect and NEVER
 * auto-returns. Cooldown expiry un-trips the model-credential breakers; only an explicit clear
 * (console reconnect / Push / admin REST) lifts the flag.
 *
 * Persistence is the OCR GLOBAL state root (`<OCR_HOME|~/.omnicell-router>/
 * suspect-credentials.json`), not per-environment — an credential is an credential
 * wherever it is used. Payload is display-safe (provider id + sha256 prefix),
 * so nothing sensitive sits in a file that survives restarts.
 */

/** Stable composite id: the same key material under two providers is two flags. */
export function suspectCredentialId(providerId: string, keyHashPrefix: string): string {
  return `${providerId}::${keyHashPrefix}`;
}

export interface SuspectCredential {
  providerId: string;
  keyHashPrefix: string;
  /** Why it was marked (diagnosis reason) — observability only. */
  reason: string;
  /** Epoch ms of the mark. */
  markedAt: number;
}

interface SuspectFile {
  version: 1;
  credentials: Record<string, SuspectCredential>;
  /**
   * Operator DISABLED credentials — a separate record from `credentials`, not a flag
   * inside it: the two lifecycles disagree. SUSPECT is auto-marked by auth
   * failure and cleared by any reconnect/Push (`clear()` deletes the entry),
   * while DISABLED is set only by an operator and must survive every reconnect
   * until the same operator lifts it. Sharing one entry would let a routine
   * reconnect silently undo a deliberate takedown.
   * Absent in files written before this feature (and ignored by older readers),
   * so the version stays 1 in both directions.
   */
  disabled?: Record<string, DisabledCredential>;
}

/** Operator-taken credential: listed, never served, until the operator re-enables it. */
export interface DisabledCredential {
  providerId: string;
  keyHashPrefix: string;
  /** Operator-supplied note (quota, rotation, abuse suspicion…) — display only. */
  reason: string;
  disabledAt: number;
}

export interface CredentialStateStoreDeps {
  /** Injection seam for tests — same CredentialPaths the stores use. */
  paths?: CredentialPaths;
  now?: () => number;
}

export class CredentialStateStore {
  private readonly nowFn: () => number;
  private readonly doc: JsonStore;
  private loaded = false;
  private credentials = new Map<string, SuspectCredential>();
  // Operator takedowns — see SuspectFile.disabled: independent lifecycle, so an
  // independent map rather than a flag that `clear()` would sweep away.
  private disabled = new Map<string, DisabledCredential>();

  constructor(deps: CredentialStateStoreDeps = {}) {
    this.nowFn = deps.now ?? Date.now;
    this.doc = new JsonStore({
      // Lazy: OCR_HOME is resolved at first touch, not at import.
      filePath: () => suspectCredentialsFile(deps.paths ?? resolveDefaultPaths()),
      now: this.nowFn,
      logTag: '[resilience]',
      // Every mutation is an operator-visible flag flip: write through, and
      // let a failed persist reach the caller (this store predates the
      // never-throw rule and its callers report the failure).
      throwOnPersistError: true,
    });
  }

  /** Where the flags live — log/diagnostic surface, never a secret. */
  public get filePath(): string {
    return this.doc.filePath;
  }

  /**
   * Load-once; a missing or malformed file is an empty set (never fatal).
   * A malformed file is moved aside on the next write (ADR-0061) instead of
   * reading as "no suspects" and being overwritten by the next mutation.
   */
  private ensureLoaded(): void {
    if (this.loaded) return;
    this.loaded = true;
    const outcome = this.doc.load((parsed) => {
      const file = parsed as Partial<SuspectFile> | null | undefined;
      if (typeof file !== 'object' || file === null) return null;
      if (file.version !== 1) return null;
      if (!file.credentials || typeof file.credentials !== 'object') return null;
      return file as SuspectFile;
    });
    if (outcome.status !== 'ok') return;
    for (const [id, entry] of Object.entries(outcome.value.credentials)) {
      const c = entry as Partial<SuspectCredential> | null;
      if (!c || typeof c.providerId !== 'string' || typeof c.keyHashPrefix !== 'string') continue;
      this.credentials.set(id, {
        providerId: c.providerId,
        keyHashPrefix: c.keyHashPrefix,
        reason: typeof c.reason === 'string' ? c.reason : '',
        markedAt: typeof c.markedAt === 'number' ? c.markedAt : 0,
      });
    }
    // Optional in v1 files (both directions): absent = nothing takedown.
    if (outcome.value.disabled && typeof outcome.value.disabled === 'object') {
      for (const [id, entry] of Object.entries(outcome.value.disabled)) {
        const d = entry as Partial<DisabledCredential> | null;
        if (!d || typeof d.providerId !== 'string' || typeof d.keyHashPrefix !== 'string') continue;
        this.disabled.set(id, {
          providerId: d.providerId,
          keyHashPrefix: d.keyHashPrefix,
          reason: typeof d.reason === 'string' ? d.reason : '',
          disabledAt: typeof d.disabledAt === 'number' ? d.disabledAt : 0,
        });
      }
    }
  }

  /** Atomic write (temp + rename), best-effort 0600 — via the shared L1 store (ADR-0061). */
  private persist(): void {
    const credentials: Record<string, SuspectCredential> = {};
    for (const [id, entry] of this.credentials) credentials[id] = entry;
    const disabled: Record<string, DisabledCredential> = {};
    for (const [id, entry] of this.disabled) disabled[id] = entry;
    // Written only when non-empty so a reader from before this feature keeps
    // parsing the file exactly as it did.
    this.doc.write({
      version: 1,
      credentials,
      ...(this.disabled.size > 0 ? { disabled } : {}),
    } satisfies SuspectFile);
  }

  /**
   * Mark an credential suspect. Idempotent: re-marking keeps the FIRST markedAt
   * (the flag's age is the audit signal) and refreshes the reason.
   * @returns true when this call created the flag.
   */
  public mark(providerId: string, keyHashPrefix: string, reason = ''): boolean {
    this.ensureLoaded();
    const id = suspectCredentialId(providerId, keyHashPrefix);
    const existing = this.credentials.get(id);
    if (existing) {
      if (existing.reason === reason) return false; // exact re-mark: no write churn
      existing.reason = reason;
      this.persist();
      return false;
    }
    this.credentials.set(id, { providerId, keyHashPrefix, reason, markedAt: this.nowFn() });
    this.persist();
    return true;
  }

  /** Lift the flag (reconnect / Push / admin). @returns true when a flag was cleared. */
  public clear(providerId: string, keyHashPrefix: string): boolean {
    this.ensureLoaded();
    if (!this.credentials.delete(suspectCredentialId(providerId, keyHashPrefix))) return false;
    this.persist();
    return true;
  }

  // -- Operator DISABLED credentials (separate lifecycle: reconnect never lifts it) --

  /**
   * Take a credential out of routing. Idempotent: re-disabling keeps the FIRST
   * `disabledAt` (the takedown's age is the audit signal) and refreshes the note.
   * @returns true when this call created the flag.
   */
  public disable(providerId: string, keyHashPrefix: string, reason = ''): boolean {
    this.ensureLoaded();
    const id = suspectCredentialId(providerId, keyHashPrefix);
    const existing = this.disabled.get(id);
    if (existing) {
      if (existing.reason === reason) return false; // exact re-disable: no write churn
      existing.reason = reason;
      this.persist();
      return false;
    }
    this.disabled.set(id, { providerId, keyHashPrefix, reason, disabledAt: this.nowFn() });
    this.persist();
    return true;
  }

  /** Put it back in routing. Only the operator does this — no automatic path exists. */
  public enable(providerId: string, keyHashPrefix: string): boolean {
    this.ensureLoaded();
    if (!this.disabled.delete(suspectCredentialId(providerId, keyHashPrefix))) return false;
    this.persist();
    return true;
  }

  public isDisabled(providerId: string, keyHashPrefix: string): boolean {
    this.ensureLoaded();
    return this.disabled.has(suspectCredentialId(providerId, keyHashPrefix));
  }

  public getDisabled(providerId: string, keyHashPrefix: string): DisabledCredential | undefined {
    this.ensureLoaded();
    return this.disabled.get(suspectCredentialId(providerId, keyHashPrefix));
  }

  public listDisabled(): DisabledCredential[] {
    this.ensureLoaded();
    return Array.from(this.disabled.values()).sort((a, b) => a.disabledAt - b.disabledAt);
  }

  public get(providerId: string, keyHashPrefix: string): SuspectCredential | undefined {
    this.ensureLoaded();
    return this.credentials.get(suspectCredentialId(providerId, keyHashPrefix));
  }

  public isSuspect(providerId: string, keyHashPrefix: string): boolean {
    return this.get(providerId, keyHashPrefix) !== undefined;
  }

  public list(): SuspectCredential[] {
    this.ensureLoaded();
    return Array.from(this.credentials.values()).sort((a, b) => a.markedAt - b.markedAt);
  }
}

// ---------------------------------------------------------------------------
// Process-wide default (the boot path uses it; tests inject their own store).
// ---------------------------------------------------------------------------

let defaultStore: CredentialStateStore | null = null;

/**
 * The process-wide store the boot path uses (paths resolved from the real
 * environment at first touch). Anything with an injected `CredentialPaths` —
 * every test — constructs its own `CredentialStateStore` instead.
 */
export function defaultCredentialStateStore(): CredentialStateStore {
  if (!defaultStore) defaultStore = new CredentialStateStore();
  return defaultStore;
}

/** Test seam: drop the memoized default so the next access re-reads env. */
export function resetCredentialStateStoreForTests(): void {
  defaultStore = null;
}
