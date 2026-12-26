import fs from 'node:fs';
import path from 'node:path';
import { renameWithRetry } from '../utils/atomic-write.js';

/**
 * L1 small-state document engine (ADR-0061).
 *
 * One whole-file JSON document per store: sync load, debounced or immediate
 * write, `renameWithRetry` atomic replace, corrupt-file quarantine, version
 * envelope. It deliberately owns NO domain semantics — no TTL, no LRU, no
 * schema migration, no merge: expiry and eviction are payload-domain facts
 * (a quota snapshot past its TTL is `stale`, not absent) and stay in the store
 * that understands them.
 *
 * Two contracts the stores rely on and this module guarantees:
 *   - a persist failure NEVER reaches the caller: it is reported through
 *     `onPersistError` / a warn line, and a pending debounced snapshot is
 *     re-scheduled so the next flush retries (a transient AV/ENOSPC lock must
 *     not cost the state machine its last write).
 *   - an unreadable/unparseable/malformed file is quarantined aside
 *     (`<file>.corrupt.<ts>`) BEFORE the first write can clobber it, and the
 *     quarantine flag clears only once that rename actually landed.
 */

export type JsonStoreLoad<T> =
  | { status: 'ok'; value: T }
  | { status: 'absent' }
  | { status: 'corrupt'; reason: string };

export interface JsonStoreOptions {
  /** Resolved lazily (memoized) so a store can derive the path from env at first touch. */
  filePath: string | (() => string);
  now?: () => number;
  /**
   * Coalesce writes for this many ms. Absent/0 → every write lands
   * synchronously (a store whose durability is read-immediately depends on it).
   */
  debounceMs?: number;
  /** Best-effort permission bits on the tmp file (Windows maps them to read-only). */
  mode?: number;
  /** Log prefix for the failure warn line, e.g. `[quota]`. */
  logTag?: string;
  /** Takes over failure reporting; the default is a console.warn line. */
  onPersistError?: (error: unknown, filePath: string) => void;
  /** Rethrow instead of reporting: only for stores whose caller must see the failure. */
  throwOnPersistError?: boolean;
}

export class JsonStore {
  private readonly pathSource: string | (() => string);
  private readonly nowFn: () => number;
  private readonly debounceMs: number;
  private readonly mode: number;
  private readonly logTag: string;
  private readonly onPersistError: ((error: unknown, filePath: string) => void) | undefined;
  private readonly throwOnPersistError: boolean;

  private resolved: string | undefined;
  private preserveCorrupt = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private pendingBuild: (() => unknown) | undefined;

  constructor(opts: JsonStoreOptions) {
    this.pathSource = opts.filePath;
    this.nowFn = opts.now ?? Date.now;
    // 0/absent = immediate write. Never round a missing value up to a timer:
    // that would silently turn a synchronous store into a debounced one.
    const debounce = opts.debounceMs ?? 0;
    this.debounceMs = debounce > 0 ? debounce : 0;
    this.mode = opts.mode ?? 0o600;
    this.logTag = opts.logTag ?? '[kv]';
    this.onPersistError = opts.onPersistError;
    this.throwOnPersistError = opts.throwOnPersistError === true;
  }

  /** Where the document lives — log/diagnostic surface, never a secret. */
  public get filePath(): string {
    if (this.resolved === undefined) {
      this.resolved = typeof this.pathSource === 'function' ? this.pathSource() : this.pathSource;
    }
    return this.resolved;
  }

  /**
   * Read the document once. Never throws: an absent file is `absent`, and
   * anything present but unusable (unreadable, unparseable, or rejected by
   * `validate`) is `corrupt` — which marks the file for quarantine on the next write.
   */
  public load<T>(validate: (parsed: unknown) => T | null): JsonStoreLoad<T> {
    const file = this.filePath;
    let raw: string;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') return { status: 'absent' };
      // Present but unreadable (EACCES, a transient AV/indexer lock): LOUD
      // empty, never a silent one — the first successful write would
      // otherwise overwrite the ledger with no trace.
      this.preserveCorrupt = true;
      this.warn(`unreadable (${code ?? 'unknown'}) — starting empty, file preserved aside on first write`);
      return { status: 'corrupt', reason: `unreadable:${code ?? 'unknown'}` };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (e) {
      this.preserveCorrupt = true;
      this.warn(`unparseable — starting empty: ${e instanceof Error ? e.message : String(e)}`);
      return { status: 'corrupt', reason: 'unparseable' };
    }
    const value = validate(parsed);
    if (value === null) {
      this.preserveCorrupt = true;
      this.warn('unexpected shape — starting empty');
      return { status: 'corrupt', reason: 'shape' };
    }
    return { status: 'ok', value };
  }

  /** Write the whole document now (synchronous). Returns whether it landed. */
  public write(payload: unknown): boolean {
    const file = this.filePath;
    let tmpPath: string | undefined;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      if (this.preserveCorrupt) {
        try {
          fs.renameSync(file, `${file}.corrupt.${this.nowFn()}`);
          // Cleared only after the aside really landed.
          this.preserveCorrupt = false;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
            // The corrupt file was already removed externally; nothing left to protect.
            this.preserveCorrupt = false;
          } else {
            // The quarantine exists to protect the corrupt original; if it cannot be
            // moved aside, do NOT clobber it with live state (ADR-0061 quarantine-before-
            // clobber). Keep the flag set so a later write retries the quarantine.
            this.report(error, file);
            return false;
          }
        }
      }
      const content = `${JSON.stringify(payload, null, 2)}\n`;
      tmpPath = `${file}.tmp.${process.pid}.${Date.now()}`;
      fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode: this.mode });
      try {
        fs.chmodSync(tmpPath, this.mode);
      } catch {
        // best effort — Windows chmod semantics differ
      }
      renameWithRetry(tmpPath, file);
      return true;
    } catch (e) {
      if (tmpPath) {
        try {
          fs.unlinkSync(tmpPath); // never orphan a tmp file beside the document
        } catch {
          // best effort
        }
      }
      this.report(e, file);
      return false;
    }
  }

  /**
   * Coalesce writes: the FIRST call starts the timer, later ones only replace
   * the thunk. The thunk is evaluated at flush time, so the file always
   * reflects the caller's latest state. Without `debounceMs` this is a plain
   * synchronous `write(build())`.
   */
  public requestSave(build: () => unknown): void {
    if (!this.debounceMs) {
      this.write(build());
      return;
    }
    this.pendingBuild = build;
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.flush();
    }, this.debounceMs);
    // Never hold the event loop open for a background snapshot.
    this.timer.unref?.();
  }

  /** Land a pending snapshot now (shutdown hook, tests, debounce expiry). */
  public flush(): boolean {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    const build = this.pendingBuild;
    if (!build) return false;
    this.pendingBuild = undefined;
    const ok = this.write(build());
    // The failure may be transient: re-schedule so the next flush retries rather
    // than leaving the last mutation permanently lost.
    if (!ok) this.pendingBuild = this.pendingBuild ?? build;
    return ok;
  }

  /** Drop a pending snapshot/timer without writing (test seam). */
  public cancelPending(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.pendingBuild = undefined;
  }

  private report(error: unknown, file: string): void {
    if (this.onPersistError) {
      this.onPersistError(error, file);
    } else {
      this.warn(`save failed (${file}): ${error instanceof Error ? error.message : String(error)}`);
    }
    if (this.throwOnPersistError) throw error;
  }

  private warn(message: string): void {
    console.warn(`${this.logTag} ${this.filePath} ${message}`);
  }
}

/** Convenience factory — reads as `open the document`, matching `openJsonStore` in ADR-0061. */
export function openJsonStore(opts: JsonStoreOptions): JsonStore {
  return new JsonStore(opts);
}
