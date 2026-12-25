import fs from 'node:fs';
import { snapshotOwnerHash, UNATTRIBUTED_OWNER_HASH } from '../session/archive-ownership.js';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { compiledSnapshotExe } from '../cli/paths.js';
import { getEnvPaths } from '../config/env.js';
import type { SessionSnapshotConfig } from '../config/types.js';
import { renameWithRetry } from '../utils/atomic-write.js';
import { sessionFileName } from '../utils/session-file.js';
import { EXT_TO_MIME, MEDIA_FILE_RE, MEDIA_HASH_RE } from '../ir/media.js';
import type { InputItem, OutputItem } from '../ir/types.js';
import { offloadInputMedia, offloadOutputMedia, rehydrateInputMedia, rehydrateOutputMedia } from './media.js';
import { ensureDirSync, storeMediaPayload } from './media-fs.js';
import type { SnapshotWorkerResponse } from './write-worker.js';
import {
  SNAPSHOT_SCHEMA,
  type SessionResumeView,
  type SessionSnapshot,
  type SnapshotAbortReason,
  type SnapshotIncompleteMarker,
  type SnapshotRequestView,
  type SnapshotResponseView,
  type SnapshotTurn,
  type SnapshotTurnOutcome,
} from './types.js';

/**
 * Session snapshot store (ADR-0038) — append-only JSONL, one record per
 * completed model request (a tool loop inside one user turn appends one
 * record per request, all stamped with the same turnIndex).
 *
 * Layout (all under `<env>/snapshots/`):
 *   <sanitized-sessionId>.jsonl        one file per session, append-only
 *   media/<sha256>.<ext>               content-addressed payloads, deduped
 *
 * WHY JSONL + append: a record is the unit of durability, and appending is the
 * only write that cannot corrupt the records already on disk when the process
 * dies mid-write. There is no compaction and no seal — the whole point of this
 * plane (unlike the capture archive) is that it stays small enough to move.
 *
 * WHY A HARD CAP on one record, not per-line truncation: a truncated record is
 * a WRONG record, not a smaller one. When one request would blow the
 * per-request budget the store writes an `incomplete` marker and stops
 * appending for that
 * session, so an export can never ship a transcript whose history silently
 * lost a tool result or a system block. The console then shows the session as
 * not exportable instead of handing over a conversation that will 400 upstream.
 *
 * Fail-open contract (same as capture): a disk error logs and drops that one
 * write; it must never break the inference hot path.
 */

export interface SnapshotTurnInput {
  apiKeyId?: string;
  sessionId: string;
  turnIndex: number | null;
  requestId: string;
  ts: number;
  servedModel: string;
  /** How the request ended (ADR-0040). Defaults to `completed`. */
  outcome?: SnapshotTurnOutcome;
  abortReason?: SnapshotAbortReason;
  /**
   * Pre-compression canonical request view, produced by `captureRequestView` at
   * the pipeline seam (a private clone — the store mutates it to offload media).
   */
  request: SnapshotRequestView;
  response: SnapshotResponseView;
}

export interface SnapshotStatus {
  enabled: boolean;
  dir: string;
  retentionDays: number;
  maxTotalMB: number;
  maxTurnMB: number;
  totalBytes: number;
  sessionCount: number;
}

const DATE_MS = 24 * 60 * 60 * 1000;

/**
 * Media younger than this is never collected: a payload is written BEFORE its
 * transcript line is appended (asynchronously), so during the write window the
 * digest is referenced by a line that is not on disk yet. An orphan simply
 * waits for a later sweep — the hourly cadence keeps the bound.
 *
 * Grace ALONE cannot close the window: a wall-clock jump (system sleep/resume,
 * a paused process) ages a payload past any fixed grace while its append is
 * still queued, and the resume-time sweep would collect a payload the pending
 * line is about to reference. `pendingMedia` (the in-memory guard) closes it
 * deterministically; the grace remains as the second line of defence for
 * writes whose queue state this process no longer remembers.
 */
const MEDIA_GC_GRACE_MS = 10 * 60 * 1000;

/** Sessions whose media-key index is retained (one entry per replayed session). */
const MEDIA_KEY_CACHE_CAP = 512;

/**
 * Strip everything the handoff plane must not carry, returning a deep clone of
 * the items so the caller's live request object stays untouched.
 *
 * - `cache` breakpoints are dropped at every level (message, part, tool,
 *   tool-result) — a KV prefix cache is keyed by bytes AND provider account and
 *   can never hit on another instance.
 * - `vendor` bags are dropped: they are carrier-private echoes that only mean
 *   something to the exact carrier that produced them.
 * Everything else — text, signatures, tool call ids, reasoning `encrypted` —
 * is preserved verbatim, because it is load-bearing for replay.
 */
function sanitizeItems<T extends InputItem | OutputItem>(items: readonly T[]): T[] {
  const clone = structuredClone(items) as T[];
  for (const item of clone) {
    const rec = item as unknown as Record<string, unknown>;
    delete rec.cache;
    delete rec.vendor;
    if (Array.isArray(rec.content)) {
      for (const part of rec.content as Record<string, unknown>[]) {
        delete part.cache;
      }
    }
  }
  return clone;
}

/** Read every line of a session file, tolerating a torn trailing line. */
function parseLines(raw: string): SnapshotTurn[] {
  const turns: SnapshotTurn[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as { kind?: string };
      if (parsed?.kind === 'turn') turns.push(parsed as SnapshotTurn);
    } catch {
      // A torn trailing line (crash mid-append) — skip it; the turn is simply
      // absent. Earlier turns are intact because append never rewrites.
    }
  }
  return turns;
}

/**
 * Compiled sidecar: a plain path resolved against the compiled ENTRY ROOT — a
 * snapshot cannot resolve a worker through `import.meta.url` (Bun issue
 * #16869), so the worker ships as a SECOND entrypoint (`build-sidecar.ts`),
 * and the root is the entries' common directory (`backend/src`). Dev /
 * `node dist`: the URL form, which Bun maps `.js` → `.ts`.
 */
function createSnapshotWorker(): Worker {
  if (compiledSnapshotExe()) return new Worker('./snapshot/write-worker.ts');
  return new Worker(new URL('./write-worker.js', import.meta.url));
}

export class SessionSnapshotStore {
  private enabled: boolean;
  private rootDir: string;
  private retentionDays: number;
  private maxTotalBytes: number;
  private maxTurnBytes: number;
  private sweepTimer?: ReturnType<typeof setInterval>;
  /** Serialized append chain so concurrent turns never interleave and flush can await. */
  private writeChain: Promise<void> = Promise.resolve();
  /** Sessions that hit a cap and must not append further this process. */
  private halted = new Set<string>();
  /**
   * Digest (`sha.ext`) → number of queued appends that still reference it.
   * A payload leaves only when its last queued line lands on disk (or its
   * append fails — the line will never exist, so the payload becomes a REAL
   * orphan). collectMedia consults this so a clock jump cannot collect media
   * out from under a queued turn.
   */
  private pendingMedia = new Map<string, number>();
  /**
   * Off-thread writer. Spawned lazily on the first recorded turn; a worker
   * error or exit is permanent — the inline chain takes over again (fail-open,
   * never a retry of the dropped turn: a duplicate line is worse than a
   * missing one).
   */
  private worker?: Worker;
  private workerDead = false;
  private workerSeq = 0;
  /** Digest keys pinned for a turn the worker is assembling right now. */
  private readonly workerKeys = new Map<number, string[]>();
  private readonly workerWaiters = new Map<number, () => void>();
  /** Per-session media-key index, valid for one transcript file signature. */
  private readonly mediaKeyCache = new Map<string, { sig: string; keys: Set<string> }>();

  constructor(config?: SessionSnapshotConfig) {
    // Mirror DEFAULT_CONFIG exactly (single source): a bare `new
    // SessionSnapshotStore()` must not default to off when the shipped default
    // is on — that divergence is how a feature silently disappears.
    this.enabled = config?.enabled ?? true;
    this.retentionDays = config?.retentionDays ?? 30;
    this.maxTotalBytes = (config?.maxTotalMB ?? 1024) * 1024 * 1024;
    this.maxTurnBytes = (config?.maxTurnMB ?? 8) * 1024 * 1024;
    this.rootDir = path.resolve(config?.dir || getEnvPaths().snapshotsDir);
    if (this.enabled) {
      // Boot cost is one readdir + stat per session file; the sweep is what
      // keeps a 30-day store from quietly outgrowing its budget across runs.
      this.ensureDir(this.rootDir);
      this.sweep();
      this.startSweepTimer();
    }
  }

  public isEnabled(): boolean {
    return this.enabled;
  }

  public getDir(): string {
    return this.rootDir;
  }

  /** Hot-apply a new config at runtime (console toggle). */
  public applyConfig(cfg?: SessionSnapshotConfig): void {
    this.enabled = cfg?.enabled ?? this.enabled;
    this.retentionDays = cfg?.retentionDays ?? this.retentionDays;
    this.maxTotalBytes = cfg?.maxTotalMB !== undefined ? cfg.maxTotalMB * 1024 * 1024 : this.maxTotalBytes;
    this.maxTurnBytes = cfg?.maxTurnMB !== undefined ? cfg.maxTurnMB * 1024 * 1024 : this.maxTurnBytes;
    const newDir = path.resolve(cfg?.dir || this.rootDir);
    if (newDir !== this.rootDir) {
      this.rootDir = newDir;
      this.halted.clear();
      this.mediaKeyCache.clear();
      // Queued appends reference the OLD directory's payloads; the guard must
      // not pin same-named digests in the new one.
      this.pendingMedia.clear();
    }
    if (this.enabled) {
      this.ensureDir(this.rootDir);
      this.startSweepTimer();
    } else {
      this.stopSweepTimer();
    }
    this.postConfigToWorker();
  }

  /**
   * Record one completed model request. Writes nothing when disabled.
   *
   * The record is assembled and appended OFF the calling stack — in the write
   * worker when it is available, in the serialized inline chain otherwise — so
   * no base64 decode, sha256, media `writeFileSync`/rename or `JSON.stringify`
   * of the turn runs before the caller returns. This runs on the response path
   * of a streaming gateway: that work used to stall every OTHER in-flight
   * stream for up to tens of milliseconds per completed turn (ADR-0038 §3).
   * The response output is cloned here, synchronously, because the caller
   * keeps mutating the live `ExecResult`.
   */
  public recordTurn(input: SnapshotTurnInput): boolean {
    if (!this.enabled) return false;
    if (this.halted.has(input.sessionId)) return false;

    // The caller already handed us a private pre-compression clone with cache /
    // vendor stripped (`snapshotRequestViewOf`), so it is safe to mutate in
    // place for media offload. Re-clone the response's output because that one
    // is the live ExecResult's array.
    const request: SnapshotRequestView = input.request;
    const response: SnapshotResponseView = {
      status: input.response.status,
      ...(input.response.reason ? { reason: input.response.reason } : {}),
      output: sanitizeItems<OutputItem>(input.response.output),
      ...(input.response.usage ? { usage: structuredClone(input.response.usage) } : {}),
    };
    const turn: SnapshotTurn = {
      schema: SNAPSHOT_SCHEMA,
      kind: 'turn',
      ownerHash: snapshotOwnerHash(input.apiKeyId ?? ''),
      sessionId: input.sessionId,
      turnIndex: input.turnIndex,
      // `completed` unless the caller says otherwise: an aborted turn keeps its
      // partial output but is never presented as a finished answer (ADR-0040).
      outcome: input.outcome ?? 'completed',
      ...(input.abortReason ? { abortReason: input.abortReason } : {}),
      requestId: input.requestId,
      ts: input.ts,
      servedModel: input.servedModel,
      request,
      response,
    };
    const file = this.fileFor(input.sessionId);

    const worker = this.ensureWorker();
    if (worker) {
      try {
        const id = ++this.workerSeq;
        // Structured-cloning the turn into the worker is a memcpy; the decode,
        // hash, stringify and fs work all happen on the other thread.
        worker.postMessage({ type: 'turn', id, sessionId: input.sessionId, file, turn });
        return true;
      } catch (err) {
        console.warn(`[snapshot] write worker post failed: ${(err as Error).message}`);
        this.abandonWorker();
      }
    }
    return this.appendInline(input, turn, file);
  }

  /** Legacy main-thread path, used when the worker is unavailable. */
  private appendInline(input: SnapshotTurnInput, turn: SnapshotTurn, file: string): boolean {
    try {
      // Offload media AFTER sanitizing so the walk sees the clone's parts, and
      // merge the entries the request and response halves contributed.
      const reqMedia = offloadInputMedia(turn.request.input, (raw, sha, ext) => this.storeMediaFile(raw, sha, ext));
      const resMedia = offloadOutputMedia(turn.response.output, (raw, sha, ext) => this.storeMediaFile(raw, sha, ext));
      const media = { ...reqMedia.entries, ...resMedia.entries };
      if (Object.keys(media).length) turn.media = media;

      const line = JSON.stringify(turn) + '\n';
      const bytes = Buffer.byteLength(line, 'utf8');
      if (bytes > this.maxTurnBytes) {
        // Too big to be a turn we could ever hand over faithfully. Halt the
        // session rather than store a giant line: export must refuse, not ship
        // a conversation that will not fit through any downstream body limit.
        this.writeIncomplete(file, input, 'turn-cap', bytes);
        return false;
      }
      this.ensureDir(path.dirname(file));
      // Register the digests BEFORE the line is durable: collectMedia skips a
      // payload a queued append still references, so a wall-clock jump
      // (sleep/resume) or a stalled disk can never let the hourly sweep
      // collect media whose transcript line has not landed yet.
      const mediaKeys = Object.keys(media);
      this.pinMedia(mediaKeys);
      // Serialize the appends through one chain so two turns of the same
      // session can never interleave mid-line, and `flush()` can await them.
      // `appendFile` itself still fails open — an unhandled rejection would kill
      // the gateway, so the catch is on the chain, never on the caller. A
      // failed append releases its digests too: without the line the payload
      // is a real orphan for the next sweep.
      this.writeChain = this.writeChain
        .then(() => fs.promises.appendFile(file, line, 'utf8'))
        .then(() => this.releaseMedia(mediaKeys), (err: Error) => {
          this.releaseMedia(mediaKeys);
          console.warn(`[snapshot] failed to append turn for ${input.sessionId}: ${err.message}`);
        });
      return true;
    } catch (err) {
      // Fail-open: a snapshot problem must never break the inference path.
      console.warn(`[snapshot] failed to append turn for ${input.sessionId}: ${(err as Error).message}`);
      return false;
    }
  }

  private ensureWorker(): Worker | undefined {
    if (this.worker) return this.worker;
    if (this.workerDead || !this.enabled) return undefined;
    try {
      const worker = createSnapshotWorker();
      // Never hold the process open for an observability writer.
      worker.unref?.();
      worker.on('message', (message: SnapshotWorkerResponse) => this.onWorkerMessage(message));
      worker.on('error', (err: Error) => {
        console.warn(`[snapshot] write worker error: ${err.message}`);
        this.abandonWorker();
      });
      worker.on('exit', (code: number) => {
        if (!this.workerDead) console.warn(`[snapshot] write worker exited (${code}); inline writes take over`);
        this.abandonWorker();
      });
      this.worker = worker;
      this.postConfigToWorker();
      return worker;
    } catch (err) {
      console.warn(`[snapshot] write worker unavailable: ${(err as Error).message}`);
      this.workerDead = true;
      return undefined;
    }
  }

  private postConfigToWorker(): void {
    try {
      this.worker?.postMessage({ type: 'config', rootDir: this.rootDir, maxTurnBytes: this.maxTurnBytes });
    } catch {
      this.abandonWorker();
    }
  }

  private postUnhaltToWorker(sessionId?: string): void {
    try {
      this.worker?.postMessage({ type: 'unhalt', ...(sessionId ? { sessionId } : {}) });
    } catch {
      this.abandonWorker();
    }
  }

  /**
   * Drop the worker and everything only IT could finish. A turn already posted
   * is lost (observability fails open) but never retried — the worker may have
   * appended the line before dying, and a duplicate transcript line is worse
   * than a missing one.
   */
  private abandonWorker(): void {
    this.worker = undefined;
    this.workerDead = true;
    for (const keys of this.workerKeys.values()) this.releaseMedia(keys);
    this.workerKeys.clear();
    for (const resolve of this.workerWaiters.values()) resolve();
    this.workerWaiters.clear();
  }

  private onWorkerMessage(message: SnapshotWorkerResponse): void {
    // A late message from an abandoned worker must not re-pin digests that
    // `abandonWorker` already released.
    if (!this.worker) return;
    if (message.type === 'media') {
      // Pin BEFORE acknowledging: the worker does not write a payload or a
      // referencing line until it sees the ack.
      this.pinMedia(message.keys);
      this.workerKeys.set(message.id, message.keys);
      try {
        this.worker?.postMessage({ type: 'media-ack', id: message.id });
      } catch {
        this.abandonWorker();
      }
    } else if (message.type === 'written') {
      this.releaseMedia(this.workerKeys.get(message.id) ?? []);
      this.workerKeys.delete(message.id);
    } else if (message.type === 'halt') {
      this.halted.add(message.sessionId);
      this.releaseMedia(this.workerKeys.get(message.id) ?? []);
      this.workerKeys.delete(message.id);
    } else if (message.type === 'failed') {
      this.releaseMedia(this.workerKeys.get(message.id) ?? []);
      this.workerKeys.delete(message.id);
      console.warn(`[snapshot] failed to append turn: ${message.message}`);
    } else if (message.type === 'flushed') {
      const resolve = this.workerWaiters.get(message.id);
      this.workerWaiters.delete(message.id);
      resolve?.();
    }
  }

  private pinMedia(keys: string[]): void {
    for (const key of keys) this.pendingMedia.set(key, (this.pendingMedia.get(key) ?? 0) + 1);
  }

  private releaseMedia(keys: string[]): void {
    for (const key of keys) {
      const n = (this.pendingMedia.get(key) ?? 0) - 1;
      if (n <= 0) this.pendingMedia.delete(key);
      else this.pendingMedia.set(key, n);
    }
  }

  /** Write an `incomplete` trailer ONCE and stop appending for that session. */
  private writeIncomplete(
    file: string,
    input: SnapshotTurnInput,
    reason: SnapshotIncompleteMarker['reason'],
    refusedBytes: number
  ): void {
    if (this.halted.has(input.sessionId)) return;
    this.halted.add(input.sessionId);
    const marker: SnapshotIncompleteMarker = {
      schema: SNAPSHOT_SCHEMA,
      kind: 'incomplete',
      ownerHash: snapshotOwnerHash(input.apiKeyId ?? ''),
      reason,
      turnIndex: input.turnIndex,
      requestId: input.requestId,
      ts: input.ts,
      refusedBytes,
      limitBytes: reason === 'turn-cap' ? this.maxTurnBytes : this.maxTotalBytes,
    };
    try {
      this.ensureDir(path.dirname(file));
      fs.appendFileSync(file, JSON.stringify(marker) + '\n', 'utf8');
    } catch {
      // Already halted in memory; the marker is best-effort.
    }
    console.warn(
      `[snapshot] session ${input.sessionId} halted (${reason}): ` +
        `turn ${input.turnIndex ?? 'none'} needs ${refusedBytes} bytes, limit ${marker.limitBytes} — export will refuse`
    );
  }

  public hasTranscript(sessionId: string): boolean {
    return fs.existsSync(this.fileFor(sessionId));
  }

  public transcriptFile(sessionId: string): string {
    return this.fileFor(sessionId);
  }

  /**
   * Media keys (`sha.ext`) this session's transcript references. Cached on the
   * file signature, so a replay view that fetches N images parses the
   * transcript once instead of N times. An unreadable transcript (missing, or
   * refused for mixing owners) references nothing.
   */
  public mediaKeysOf(sessionId: string): Set<string> {
    const stat = fs.lstatSync(this.fileFor(sessionId), { throwIfNoEntry: false, bigint: true });
    if (!stat || !stat.isFile()) return new Set();
    const sig = [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join('/');
    const cached = this.mediaKeyCache.get(sessionId);
    if (cached?.sig === sig) return cached.keys;
    const keys = new Set<string>();
    for (const turn of this.read(sessionId)?.turns ?? []) {
      for (const key of Object.keys(turn.media ?? {})) keys.add(key);
    }
    if (this.mediaKeyCache.size >= MEDIA_KEY_CACHE_CAP) this.mediaKeyCache.clear();
    this.mediaKeyCache.set(sessionId, { sig, keys });
    return keys;
  }

  /** Read one session's full transcript (turns + any incomplete marker). */
  public read(sessionId: string): SessionSnapshot | null {
    const file = this.fileFor(sessionId);
    let raw: string;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch {
      return null;
    }
    const turns: SnapshotTurn[] = [];
    let owner: string | undefined;
    let incomplete: SessionSnapshot['incomplete'];
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed) as { kind?: string; ownerHash?: string; sessionId?: string };
        if (parsed?.kind === 'turn' || parsed?.kind === 'incomplete') {
          if (parsed.kind === 'turn' && parsed.sessionId !== sessionId) return null;
          // Ownership is EVIDENCE, never a requirement: a record that names
          // nobody (no ownerHash — an upgrade or an imported bundle — or the
          // unattributable no-principal hash) neither latches nor conflicts.
          // Two records that positively name DIFFERENT owners still refuse the
          // whole transcript — that is the cross-owner case.
          if (parsed.ownerHash !== undefined && parsed.ownerHash !== UNATTRIBUTED_OWNER_HASH) {
            owner ??= parsed.ownerHash;
            if (owner !== parsed.ownerHash) return null;
          }
          delete parsed.ownerHash;
        }
        if (parsed?.kind === 'turn') turns.push(parsed as SnapshotTurn);
        else if (parsed?.kind === 'incomplete') {
          const m = parsed as SnapshotIncompleteMarker;
          incomplete = {
            reason: m.reason,
            turnIndex: m.turnIndex,
            requestId: m.requestId,
            ts: m.ts,
            refusedBytes: m.refusedBytes,
            limitBytes: m.limitBytes,
          };
        }
      } catch {
        // torn line — skip
      }
    }
    if (!turns.length && !incomplete) return null;
    const createdAt = turns[0]?.ts ?? incomplete?.ts ?? 0;
    const updatedAt = Math.max(turns[turns.length - 1]?.ts ?? 0, incomplete?.ts ?? 0);
    return {
      sessionId,
      schema: SNAPSHOT_SCHEMA,
      createdAt,
      updatedAt,
      turns,
      ...(incomplete ? { incomplete } : {}),
    };
  }

  /**
   * Accumulate the session's history into a transport-neutral resume payload.
   *
   * Each stored record already carries the FULL input as it was sent, so the
   * accumulated history is the LAST COMPLETED record's `input` plus its own
   * output — not a fold of every record's delta. That is what makes the resume
   * faithful: the last request is exactly what a client would resend on its
   * next turn, so appending the last response reproduces the next request's
   * history without re-deriving any boundary.
   *
   * ABORTED / FAILED records are skipped as the resume anchor (ADR-0040): their
   * output is a fragment the model never finished, and resuming from it would
   * tell the next client that fragment was a completed answer. If the session's
   * latest records are all aborted, the resume falls back to the last completed
   * one; a session with NO completed record has nothing resumable. Refuses
   * (returns null) when the session is incomplete, so a caller never resumes a
   * broken conversation.
   */
  public resumeView(sessionId: string): SessionResumeView | null {
    const snap = this.read(sessionId);
    if (!snap || !snap.turns.length || snap.incomplete) return null;
    const last = [...snap.turns].reverse().find((t) => t.outcome === 'completed');
    if (!last) return null;
    // Rehydrate media on a clone so the read view is complete on its own.
    const input = structuredClone(last.request.input);
    const output = structuredClone(last.response.output);
    const read = (sha: string) => this.readMedia(sha);
    rehydrateInputMedia(input, read);
    rehydrateOutputMedia(output, read);
    // The output items ARE assistant history; append them after the input.
    const fullInput: InputItem[] = [...input, ...output];
    const media = { ...(last.media ?? {}) };
    return {
      sessionId,
      model: last.servedModel || last.request.model,
      ...(last.request.instructions !== undefined ? { instructions: last.request.instructions } : {}),
      input: fullInput,
      ...(last.request.tools ? { tools: last.request.tools } : {}),
      ...(last.request.toolChoice ? { toolChoice: last.request.toolChoice } : {}),
      ...(last.request.parallelToolCalls !== undefined ? { parallelToolCalls: last.request.parallelToolCalls } : {}),
      turns: snap.turns.filter((t) => t.outcome === 'completed').length,
      ...(Object.keys(media).length ? { media } : {}),
    };
  }

  /** Session ids with a snapshot file, newest-active first (by file mtime). */
  public listSessions(): Array<{ sessionId: string; turns: number; updatedAt: number }> {
    let names: string[];
    try {
      names = fs.readdirSync(this.rootDir);
    } catch {
      return [];
    }
    const rows: Array<{ sessionId: string; turns: number; updatedAt: number }> = [];
    for (const name of names) {
      if (!name.endsWith('.jsonl')) continue;
      const fp = path.join(this.rootDir, name);
      try {
        const stat = fs.statSync(fp);
        if (!stat.isFile()) continue;
        const turns = parseLines(fs.readFileSync(fp, 'utf8'));
        if (!turns.length) continue;
        rows.push({ sessionId: turns[0]!.sessionId, turns: turns.length, updatedAt: stat.mtimeMs });
      } catch {
        // skip unreadable
      }
    }
    return rows.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  /**
   * Delete a session's transcript. Shared `media/` is NOT touched: a digest may
   * be referenced by another session, so payload cleanup belongs to the hourly
   * sweep, which derives liveness from the surviving transcripts (ADR-0038).
   */
  public deleteSession(sessionId: string): boolean {
    const file = this.fileFor(sessionId);
    let existed = false;
    try {
      fs.rmSync(file, { force: true });
      existed = true;
    } catch {
      existed = false;
    }
    this.halted.delete(sessionId);
    this.mediaKeyCache.delete(sessionId);
    this.postUnhaltToWorker(sessionId);
    return existed;
  }

  /** True when this session stopped being completable (export must refuse). */
  public isIncomplete(sessionId: string): boolean {
    return this.read(sessionId)?.incomplete !== undefined;
  }

  /**
   * Read one offloaded media payload by its 16–64 hex hash prefix. Media lives
   * in ONE content-addressed `media/` dir shared by every session (a payload is
   * session-independent by construction — several sessions resending the same
   * screenshot land the bytes once).
   */
  public readMedia(hash: string): Buffer | null {
    if (!MEDIA_HASH_RE.test(hash)) return null;
    const dir = path.join(this.rootDir, 'media');
    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch {
      return null;
    }
    const name = names
      .sort()
      .find((n) => {
        const stem = n.slice(0, n.lastIndexOf('.'));
        return stem === hash || (stem.length === 64 && stem.startsWith(hash));
      });
    if (!name || !MEDIA_FILE_RE.test(name)) return null;
    try {
      return fs.readFileSync(path.join(dir, name));
    } catch {
      return null;
    }
  }

  /**
   * Land a verified bundle (ADR-0038 import). The caller has already parsed and
   * checksum-verified it; this writes the media first (so a transcript can
   * never reference a file that is not yet on disk) and then the transcript
   * atomically. `sessionId` may differ from the bundle's own — an operator
   * re-homing a conversation onto a fresh id — and is written into every line.
   * Returns the count of turns and media files written.
   */
  public importBundle(
    turns: SnapshotTurn[],
    media: Map<string, Uint8Array>,
    sessionId: string
  ): { turns: number; media: number } {
    const mediaDir = path.join(this.rootDir, 'media');
    let mediaWritten = 0;
    for (const [key, body] of media) {
      const m = /^([0-9a-f]{64})\.([a-z0-9]{1,8})$/.exec(key);
      if (!m) continue;
      const fp = path.join(mediaDir, key);
      try {
        if (!fs.existsSync(fp)) {
          this.ensureDir(mediaDir);
          const tmp = `${fp}.${process.pid}.${crypto.randomUUID().slice(0, 8)}.tmp`;
          fs.writeFileSync(tmp, body);
          renameWithRetry(tmp, fp);
        }
        mediaWritten++;
      } catch (err) {
        console.warn(`[snapshot] import media write failed for ${key}: ${(err as Error).message}`);
      }
    }
    const file = this.fileFor(sessionId);
    this.ensureDir(path.dirname(file));
    // An imported bundle cannot assert local application ownership.
    const lines = turns.map((t) => JSON.stringify({ ...t, sessionId, ownerHash: undefined }) + '\n').join('');
    const tmp = `${file}.${process.pid}.${crypto.randomUUID().slice(0, 8)}.tmp`;
    fs.writeFileSync(tmp, lines, 'utf8');
    renameWithRetry(tmp, file);
    this.halted.delete(sessionId);
    this.mediaKeyCache.delete(sessionId);
    this.postUnhaltToWorker(sessionId);
    return { turns: turns.length, media: mediaWritten };
  }

  /** Resolve a media file's content type and name for a read route. */
  public mediaMeta(hash: string): { contentType: string; fileName: string } | null {
    if (!MEDIA_HASH_RE.test(hash)) return null;
    const dir = path.join(this.rootDir, 'media');
    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch {
      return null;
    }
    const name = names.find((n) => {
      const stem = n.slice(0, n.lastIndexOf('.'));
      return stem === hash || (stem.length === 64 && stem.startsWith(hash));
    });
    if (!name || !MEDIA_FILE_RE.test(name)) return null;
    const ext = name.slice(name.lastIndexOf('.') + 1);
    return { contentType: EXT_TO_MIME[ext] ?? 'application/octet-stream', fileName: name };
  }

  /** Read a payload's raw bytes straight from the shared media dir (for bundles). */
  public readMediaByKey(key: string): Buffer | null {
    const m = /^([0-9a-f]{64})\.([a-z0-9]{1,8})$/.exec(key);
    if (!m) return null;
    try {
      return fs.readFileSync(path.join(this.rootDir, 'media', key));
    } catch {
      return null;
    }
  }

  /** Resolve content type and filename for an exact content-addressed key (`sha256.ext`). */
  public mediaMetaByKey(key: string): { contentType: string; fileName: string } | null {
    const m = /^([0-9a-f]{64})\.([a-z0-9]{1,8})$/.exec(key);
    if (!m) return null;
    return { contentType: EXT_TO_MIME[m[2]] ?? 'application/octet-stream', fileName: key };
  }

  public getStatus(): SnapshotStatus {
    const { totalBytes, sessionCount } = this.footprint();
    return {
      enabled: this.enabled,
      dir: this.rootDir,
      retentionDays: this.retentionDays,
      maxTotalMB: Math.round(this.maxTotalBytes / (1024 * 1024)),
      maxTurnMB: Math.round(this.maxTurnBytes / (1024 * 1024)),
      totalBytes,
      sessionCount,
    };
  }

  public stop(): void {
    this.stopSweepTimer();
  }

  /**
   * Await every queued turn append. Tests and shutdown call this so a
   * just-recorded turn is on disk before the caller reads it back; production
   * reads (`read`/`resumeView`/`export`) are reachable only through the admin
   * API, which runs long after the write queue drains.
   */
  public async flush(): Promise<void> {
    await this.writeChain;
    const worker = this.worker;
    if (!worker) return;
    const id = ++this.workerSeq;
    await new Promise<void>((resolve) => {
      this.workerWaiters.set(id, resolve);
      try {
        // Worker messages are ordered: this reply lands only after every turn
        // posted before it has been appended (or halted/failed).
        worker.postMessage({ type: 'flush', id });
      } catch {
        this.workerWaiters.delete(id);
        resolve();
      }
    });
  }

  /**
   * Retention sweep: delete session files older than retentionDays; collect
   * media no surviving transcript references; then trim by size and collect
   * again (a trimmed session's digests may have just become unreferenced).
   *
   * Media is content-addressed and SHARED across sessions, so it can never be
   * deleted WITH a transcript — the digest may be referenced by another one.
   * It is "left to the retention sweep" (ADR-0038) in exactly this sense: the
   * sweep derives the live digest set from the surviving transcripts and drops
   * every `media/` payload outside it, which is what keeps a media-heavy store
   * inside `maxTotalMB` (counting media without ever releasing it would let
   * `media/` grow unbounded once it alone exceeded the budget).
   */
  public sweep(): void {
    let entries: string[];
    try {
      entries = fs.readdirSync(this.rootDir);
    } catch {
      return;
    }
    const cutoff = Date.now() - this.retentionDays * DATE_MS;
    const files: Array<{ fp: string; mtime: number; size: number }> = [];
    for (const name of entries) {
      if (!name.endsWith('.jsonl')) continue;
      const fp = path.join(this.rootDir, name);
      try {
        const st = fs.statSync(fp);
        if (!st.isFile()) continue;
        if (st.mtimeMs < cutoff) {
          fs.rmSync(fp, { force: true });
          continue;
        }
        files.push({ fp, mtime: st.mtimeMs, size: st.size });
      } catch {
        // skip
      }
    }
    // Collect BEFORE the size math: dropping unreferenced payloads can bring
    // the store back under budget without sacrificing another session.
    this.collectMedia();
    let total = files.reduce((s, f) => s + f.size, 0);
    total += this.mediaBytes();
    if (total <= this.maxTotalBytes) return;
    // Oldest first.
    files.sort((a, b) => a.mtime - b.mtime);
    let trimmed = false;
    for (const f of files) {
      if (total <= this.maxTotalBytes) break;
      try {
        fs.rmSync(f.fp, { force: true });
        total -= f.size;
        trimmed = true;
      } catch {
        // skip
      }
    }
    if (trimmed) this.collectMedia();
  }

  /**
   * Delete `media/` payloads no surviving transcript references.
   *
   * Three fail-safe rules, each a silent-corruption bug when broken:
   *  - an unreadable or unparseable transcript ABORTS the whole pass — a torn
   *    line may reference any digest, so deleting on a partial view would
   *    corrupt a bundle later;
   *  - a payload inside the grace window is kept (see `MEDIA_GC_GRACE_MS`);
   *  - a payload a QUEUED append still references is kept regardless of age
   *    (`pendingMedia`): a wall-clock jump can age a payload past the grace
   *    while its transcript line is still in the write queue.
   */
  private collectMedia(): void {
    const dir = path.join(this.rootDir, 'media');
    let mediaNames: string[];
    try {
      mediaNames = fs.readdirSync(dir);
    } catch {
      return; // no media dir — nothing to collect
    }
    let transcripts: string[];
    try {
      transcripts = fs.readdirSync(this.rootDir).filter((n) => n.endsWith('.jsonl'));
    } catch {
      return;
    }
    const live = new Set<string>();
    for (const name of transcripts) {
      let text: string;
      try {
        text = fs.readFileSync(path.join(this.rootDir, name), 'utf8');
      } catch {
        return;
      }
      for (const line of text.split('\n')) {
        if (!line.trim()) continue;
        let parsed: { media?: Record<string, unknown> };
        try {
          parsed = JSON.parse(line) as { media?: Record<string, unknown> };
        } catch {
          return;
        }
        if (parsed && typeof parsed === 'object' && parsed.media && typeof parsed.media === 'object') {
          for (const key of Object.keys(parsed.media)) live.add(key);
        }
      }
    }
    const cutoff = Date.now() - MEDIA_GC_GRACE_MS;
    for (const name of mediaNames) {
      if (live.has(name) || this.pendingMedia.has(name)) continue;
      if (!MEDIA_FILE_RE.test(name)) continue; // tmp leftovers / foreign files: not ours to delete
      const fp = path.join(dir, name);
      try {
        if (fs.statSync(fp).mtimeMs > cutoff) continue;
        fs.rmSync(fp, { force: true });
      } catch {
        // skip
      }
    }
  }

  private mediaBytes(): number {
    const dir = path.join(this.rootDir, 'media');
    let total = 0;
    try {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!e.isFile()) continue;
        try {
          total += fs.statSync(path.join(dir, e.name)).size;
        } catch {
          // skip
        }
      }
    } catch {
      // no media dir
    }
    return total;
  }

  private footprint(): { totalBytes: number; sessionCount: number } {
    let totalBytes = 0;
    let sessionCount = 0;
    try {
      for (const e of fs.readdirSync(this.rootDir, { withFileTypes: true })) {
        if (!e.isFile() || !e.name.endsWith('.jsonl')) continue;
        sessionCount++;
        try {
          totalBytes += fs.statSync(path.join(this.rootDir, e.name)).size;
        } catch {
          // skip
        }
      }
    } catch {
      // no dir
    }
    totalBytes += this.mediaBytes();
    return { totalBytes, sessionCount };
  }

  private fileFor(sessionId: string): string {
    return path.join(this.rootDir, sessionFileName(sessionId));
  }

  /**
   * Content-addressed media write (shared with the write worker so the two
   * paths can never disagree about layout or dedup).
   */
  private storeMediaFile(raw: Buffer, sha256: string, ext: string): boolean {
    return storeMediaPayload(this.rootDir, raw, sha256, ext);
  }

  private ensureDir(dir: string): void {
    ensureDirSync(dir);
  }

  private startSweepTimer(): void {
    if (this.sweepTimer) return;
    this.sweepTimer = setInterval(() => this.sweep(), 60 * 60 * 1000);
    this.sweepTimer.unref?.();
  }

  private stopSweepTimer(): void {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = undefined;
    }
  }
}
