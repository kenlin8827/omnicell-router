import type { CredentialPaths } from '../opencode/credentials/paths.js';
import { disabledProvidersFile, resolveDefaultPaths } from '../opencode/credentials/paths.js';
import { JsonStore } from '../kv/json-store.js';

/**
 * Provider-level operator takedown (disable / enable).
 *
 * This is ROUTER state, not connection truth: a disabled provider keeps its
 * defs node, models, credentials and console card — only the routing pool drops
 * it. Persistence is the OCR GLOBAL state root
 * (`<OCR_HOME>/disabled-providers.json`, same root and lifecycle precedent as
 * `suspect-credentials.json`), never `providers.json` — that file is the
 * connection truth AND the sync materializer's source (ADR-0010), so a router
 * control flag written there would travel to client configs.
 *
 * Lifecycle: set only by an operator. Lifted by the operator (`/enable`) or by
 * connecting NEW key material to the provider — a fresh credential is the
 * operator asking it to serve again. While the provider still exists nothing
 * else clears it: an idempotent reconnect (same key, deduped), a cooldown, a
 * breaker reset and Push all leave it standing.
 */

export interface ProviderTakedown {
  providerId: string;
  /** Operator note (display only). */
  reason: string;
  /** Epoch ms of the FIRST takedown (re-disabling keeps it — the age is the audit signal). */
  disabledAt: number;
}

interface TakedownFile {
  version: 1;
  updated: number;
  providers: Record<string, Omit<ProviderTakedown, 'providerId'>>;
}

export interface ProviderTakedownStoreDeps {
  /** Injection seam for tests — same CredentialPaths the stores use. */
  paths?: CredentialPaths;
  now?: () => number;
}

export class ProviderTakedownStore {
  private readonly nowFn: () => number;
  private readonly doc: JsonStore;
  private loaded = false;
  private entries = new Map<string, ProviderTakedown>();

  constructor(deps: ProviderTakedownStoreDeps = {}) {
    this.nowFn = deps.now ?? Date.now;
    this.doc = new JsonStore({
      // The path stays lazy: OCR_HOME is resolved at first touch, not at import.
      filePath: () => disabledProvidersFile(deps.paths ?? resolveDefaultPaths()),
      now: this.nowFn,
      logTag: '[takedown]',
      // A takedown the operator cannot see written is worse than an error:
      // this store's callers own the console response, so the failure travels.
      throwOnPersistError: true,
    });
  }

  /** Where the takedowns live — log/diagnostic surface, never a secret. */
  public get filePath(): string {
    return this.doc.filePath;
  }

  /** Load-once; a missing or malformed file is an empty set (never fatal). */
  private ensureLoaded(): void {
    if (this.loaded) return;
    this.loaded = true;
    const outcome = this.doc.load((parsed) => {
      const file = parsed as Partial<TakedownFile> | null | undefined;
      if (typeof file !== 'object' || file === null) return null;
      if (file.version !== 1 || typeof file.providers !== 'object' || file.providers === null) return null;
      return file as TakedownFile;
    });
    if (outcome.status !== 'ok') return;
    for (const [providerId, entry] of Object.entries(outcome.value.providers)) {
      const e = entry as Partial<ProviderTakedown> | undefined;
      if (!e || typeof e !== 'object') continue;
      this.entries.set(providerId, {
        providerId,
        reason: typeof e.reason === 'string' ? e.reason : '',
        disabledAt: Number.isFinite(e.disabledAt) ? Number(e.disabledAt) : this.nowFn(),
      });
    }
  }

  /** Whole-file write through the shared L1 document store (atomic replace, 0600). */
  private persist(): void {
    const providers: TakedownFile['providers'] = {};
    for (const [id, entry] of this.entries) {
      providers[id] = { reason: entry.reason, disabledAt: entry.disabledAt };
    }
    this.doc.write({ version: 1, updated: this.nowFn(), providers } satisfies TakedownFile);
  }

  public isDisabled(providerId: string): boolean {
    this.ensureLoaded();
    return this.entries.has(providerId);
  }

  public get(providerId: string): ProviderTakedown | undefined {
    this.ensureLoaded();
    return this.entries.get(providerId);
  }

  public list(): ProviderTakedown[] {
    this.ensureLoaded();
    return [...this.entries.values()];
  }

  /**
   * Take one provider out of routing. Idempotent: re-disabling keeps the FIRST
   * `disabledAt` and refreshes the note.
   * @returns true when this call created the takedown.
   */
  public disable(providerId: string, reason = ''): boolean {
    this.ensureLoaded();
    const existing = this.entries.get(providerId);
    if (existing) {
      if (existing.reason === reason) return false; // exact re-disable: no write churn
      existing.reason = reason;
      this.persist();
      return false;
    }
    this.entries.set(providerId, { providerId, reason, disabledAt: this.nowFn() });
    this.persist();
    return true;
  }

  /** Put it back in routing (the only path that does). @returns true when lifted. */
  public enable(providerId: string): boolean {
    this.ensureLoaded();
    if (!this.entries.delete(providerId)) return false;
    this.persist();
    return true;
  }
}

let singleton: ProviderTakedownStore | undefined;

/** The process-wide store (boot pool + console routes read the same instance). */
export function getProviderTakedownStore(): ProviderTakedownStore {
  return (singleton ??= new ProviderTakedownStore());
}

/** Test seam: swap the process-wide store (undefined restores the lazy default). */
export function setProviderTakedownStoreForTests(store: ProviderTakedownStore | undefined): void {
  singleton = store;
}
