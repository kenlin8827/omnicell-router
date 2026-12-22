import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { WarnThrottle } from '../observability/warn-throttle.js';
import type { CompactionItem, InputItem, OutputItem, ResponsesCompactionOrigin } from '../ir/types.js';
import type { ChatCompletionResponse, ChatMessage } from '../types/openai.js';
import { chatRequestToIR, chatResponseToIR } from '../ir/adapters/openai-chat.js';

/**
 * Gateway-owned Responses conversation tree. Every node stores canonical input
 * and output items, so continuation works across providers without reducing
 * reasoning, multimodal tool output or item ids to Chat Completions messages.
 */
const MAX_NODES = 20_000;
const HOT_NODES = 100;
/**
 * Resolved chains stay resident. Rebuilding one from the log walks newest to
 * oldest, so evicting by insertion order re-reads the whole chain on every
 * continuation; pinning the chains that were actually resolved keeps a live
 * conversation in memory while only idle history pays a cold read.
 */
const PINNED_CHAIN_LIMIT = 8;
const PINNED_NODE_BUDGET = 4_000;
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
/**
 * Warn-only per-node size threshold (ADR-0050 §5). A node above it is still
 * persisted: the node is already in memory, and dropping it from the recovery
 * log would silently break `previous_response_id` chains on restart. Real
 * compaction turns carry ~112KiB blobs plus the expanded history, so the
 * default leaves headroom while still flagging pathological growth.
 */
const DEFAULT_MAX_NODE_BYTES = 1024 * 1024;
const DEFAULT_MAX_TOTAL_MB = 64;
const COMPACT_EVERY_APPENDS = 1000;

export interface RespNode {
  v: 3;
  id: string;
  parent: string | null;
  sessionId: string;
  model: string;
  input: InputItem[];
  output: OutputItem[];
  compactionOrigin?: ResponsesCompactionOrigin;
  /** Fingerprints only, for standalone compact results whose contents we do not retain. */
  compactionKeys?: string[];
  createdAt: number;
}

export interface RespStorePersistenceOptions {
  filePath: string;
  /** Warn threshold, not a persistence cutoff — oversized nodes are still written. */
  maxNodeBytes?: number;
  maxTotalMB?: number;
}

export interface RespStoreReplayStats {
  loaded: number;
  expired: number;
  malformed: number;
  oversized: number;
  /** The log exists but could not be read: this process runs memory-only. */
  recoveryDisabled?: boolean;
}

interface DiskNode {
  offset: number;
  bytes: number;
  createdAt: number;
  sessionId: string;
}

interface PersistState {
  filePath: string;
  maxNodeBytes: number;
  maxTotalBytes: number;
  writeChain: Promise<void>;
  appendsSinceCompact: number;
  fileBytes: number;
  compactPromise: Promise<void> | null;
  compactDirty: boolean;
  index: Map<string, DiskNode>;
  pending: Map<string, RespNode>;
}

export function newResponseId(): string {
  return 'resp_' + crypto.randomBytes(12).toString('hex');
}

function extensionPayloadType(item: InputItem | OutputItem): string | undefined {
  if (item.type !== 'extension' || item.protocol !== 'openai-responses' || item.wireExact) return undefined;
  const p = item.payload;
  if (typeof p !== 'object' || p === null || Array.isArray(p)) return undefined;
  const t = (p as Record<string, unknown>).type;
  return typeof t === 'string' ? t : undefined;
}

/** True for a compaction barrier in either representation: the first-class
 * item, or a legacy extension catch-all slot (ADR-0050 §3 read-time). */
export function compactionFingerprint(item: unknown): string | undefined {
  if (!item || typeof item !== 'object') return undefined;
  const wire = item as Record<string, unknown>;
  const payload = wire.type === 'extension' && wire.protocol === 'openai-responses' ? wire.payload : wire;
  if (!payload || typeof payload !== 'object') return undefined;
  const flat = payload as Record<string, unknown>;
  const blob = flat.type === 'compaction' && typeof flat.encrypted_content === 'string' ? flat.encrypted_content : undefined;
  return blob ? crypto.createHash('sha256').update(blob).digest('hex') : undefined;
}

export function isCompactionBarrier(item: InputItem | OutputItem): boolean {
  return item.type === 'compaction' || extensionPayloadType(item) === 'compaction';
}

/** True for the trailing `compaction_trigger` directive (native v2). */
export function isCompactionTrigger(item: InputItem | OutputItem): boolean {
  return item.type !== 'compaction' && extensionPayloadType(item) === 'compaction_trigger';
}

/** Index of the most recent compaction barrier, or -1 when none is present. */
export function mostRecentBarrierIndex<T extends InputItem | OutputItem>(input: readonly T[]): number {
  let last = -1;
  for (let i = 0; i < input.length; i += 1) {
    if (isCompactionBarrier(input[i]!)) last = i;
  }
  return last;
}

/**
 * ADR-0050 §3: keep everything from the most recent barrier ONWARDS — a reader
 * truncates AT a compaction item (the barrier itself stays, it carries the
 * summary) and never crosses back before it.
 */
export function truncateAtMostRecentBarrier<T extends InputItem>(input: T[]): T[] {
  const last = mostRecentBarrierIndex(input);
  return last >= 0 ? input.slice(last) : input;
}

/** Drop stored `compaction_trigger` directives on REPLAY only (ADR-0050:114):
 * replaying a directive re-triggers compaction every turn. */
function dropCompactionTriggers(input: InputItem[]): InputItem[] {
  return input.filter((item) => !isCompactionTrigger(item));
}

/** Promote a legacy extension-slot compaction item to first-class (idempotent). */
function promoteCompaction<T extends InputItem | OutputItem>(item: T): T | CompactionItem {
  if (item.type !== 'extension' || item.protocol !== 'openai-responses' || item.wireExact) return item;
  const p = item.payload;
  if (typeof p !== 'object' || p === null || Array.isArray(p)) return item;
  const rec = p as Record<string, unknown>;
  if (rec.type !== 'compaction') return item;
  const { id, encrypted_content, internal_chat_message_metadata_passthrough } = rec;
  const payload: Record<string, unknown> = { ...rec };
  delete payload.type;
  delete payload.id;
  delete payload.encrypted_content;
  delete payload.internal_chat_message_metadata_passthrough;
  return {
    type: 'compaction',
    ...(typeof id === 'string' ? { id } : {}),
    ...(typeof encrypted_content === 'string' ? { encrypted_content } : {}),
    ...(internal_chat_message_metadata_passthrough !== undefined
      ? { internal_chat_message_metadata_passthrough }
      : {}),
    payload,
  };
}

/**
 * ADR-0050 §3: PERMANENT read-time normalizer. Nodes persisted before
 * compaction became first-class stored the blob in the extension catch-all;
 * promote those items on every load. It is not a migration step to delete
 * later — the raw payload fields survive verbatim, only the carrier slot
 * changes, and the promotion is idempotent for already-normalized nodes.
 */
function normalizeNode(node: RespNode): RespNode {
  return {
    ...node,
    v: 3,
    input: node.input.map(promoteCompaction),
    output: node.output.map(promoteCompaction),
  };
}

/** Explicit v1 recovery-log migration; the live store is IR-only. */
function nodeFromJson(raw: unknown): RespNode | null {
  const n = raw as Omit<Partial<RespNode>, 'v'> & {
    /** On disk this is a version NUMBER; v2 lines predate the v3 literal type. */
    v?: number;
    assistant?: { role: 'assistant'; content: string; tool_calls?: unknown[]; reasoning_content?: string; refusal?: string };
  };
  if (!n || typeof n.id !== 'string' || (n.parent !== null && typeof n.parent !== 'string') ||
    typeof n.sessionId !== 'string' || typeof n.model !== 'string' || typeof n.createdAt !== 'number' ||
    !Array.isArray(n.input)) return null;
  if (n.v === 2 || n.v === 3) {
    if (!Array.isArray(n.output)) return null;
    return normalizeNode({ ...n, v: 3 } as RespNode);
  }
  if (!n.assistant || n.assistant.role !== 'assistant' || typeof n.assistant.content !== 'string') return null;
  try {
    const input = chatRequestToIR({
      model: n.model, stream: false, messages: n.input as unknown as ChatMessage[],
    }).input;
    const legacy: ChatCompletionResponse = {
      id: n.id, object: 'chat.completion', created: Math.floor(n.createdAt / 1000), model: n.model,
      choices: [{
        index: 0, finish_reason: 'stop',
        message: {
          role: 'assistant', content: n.assistant.content,
          ...(n.assistant.tool_calls ? { tool_calls: n.assistant.tool_calls as ChatCompletionResponse['choices'][number]['message']['tool_calls'] } : {}),
          ...(n.assistant.reasoning_content ? { reasoning_content: n.assistant.reasoning_content } : {}),
          ...(n.assistant.refusal ? { refusal: n.assistant.refusal } : {}),
        },
      }],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    };
    return normalizeNode({
      v: 3, id: n.id, parent: n.parent, sessionId: n.sessionId, model: n.model,
      input, output: chatResponseToIR(legacy).output, createdAt: n.createdAt,
    });
  } catch {
    return null;
  }
}

export class RespStore {
  private nodes = new Map<string, RespNode>();
  private compactionOrigins = new Map<string, { id: string; createdAt: number; origin: ResponsesCompactionOrigin }>();
  private pinnedChains = new Map<string, { ids: string[]; sessionId: string }>();
  private pinnedRefs = new Map<string, number>();
  private pinnedTotal = 0;
  private holdEviction = false;
  private persist?: PersistState;
  private readonly warns = new WarnThrottle();

  public append(node: RespNode): void {
    this.nodes.set(node.id, node);
    this.indexCompaction(node);
    this.sweep();
    this.persistAppend(node);
  }

  private indexCompaction(node: RespNode): void {
    if (!node.compactionOrigin) return;
    const keys = node.compactionKeys ?? node.output.flatMap(item => {
      const key = compactionFingerprint(item);
      return key ? [key] : [];
    });
    for (const key of keys) {
      this.compactionOrigins.set(key, { id: node.id, createdAt: node.createdAt, origin: node.compactionOrigin });
      if (this.compactionOrigins.size > MAX_NODES) {
        const oldest = this.compactionOrigins.keys().next().value;
        if (oldest !== undefined) this.compactionOrigins.delete(oldest);
      }
    }
  }

  public compactionOriginOf(input: readonly InputItem[]): ResponsesCompactionOrigin | undefined {
    for (let index = input.length - 1; index >= 0; index--) {
      const key = compactionFingerprint(input[index]);
      if (!key) continue;
      const tracked = this.compactionOrigins.get(key);
      return tracked && Date.now() - tracked.createdAt <= MAX_AGE_MS
        && (this.nodes.has(tracked.id) || this.persist?.index.has(tracked.id) || this.persist?.pending.has(tracked.id))
        ? tracked.origin : undefined;
    }
    return undefined;
  }

  public get(id: string): RespNode | undefined {
    const node = this.nodes.get(id);
    const p = this.persist;
    const hot = node ?? p?.pending.get(id);
    if (hot) {
      if (Date.now() - hot.createdAt > MAX_AGE_MS) return undefined;
      if (node) {
        // Hit order is the eviction order: a node that keeps being read must
        // not be evicted while newer idle nodes stay put.
        this.nodes.delete(id);
        this.nodes.set(id, node);
      }
      return hot;
    }
    const entry = p?.index.get(id);
    if (!p || !entry || Date.now() - entry.createdAt > MAX_AGE_MS) return undefined;
    try {
      const fd = fs.openSync(p.filePath, 'r');
      try {
        const data = Buffer.allocUnsafe(entry.bytes);
        if (fs.readSync(fd, data, 0, data.length, entry.offset) !== data.length) {
          this.warns.warn('resp-store-short-read',
            `[resp-store] recovery log ended inside node ${id}'s record — treating it as missing.`);
          return undefined;
        }
        const restored = nodeFromJson(JSON.parse(data.toString('utf8')));
        if (restored?.id !== id) return undefined;
        this.nodes.set(id, restored);
        this.sweep();
        return restored;
      } finally {
        fs.closeSync(fd);
      }
    } catch (err) {
      this.warns.warn('resp-store-read-failed', `[resp-store] cannot read a recovery node: ${(err as Error).message}`);
      return undefined;
    }
  }

  public get size(): number {
    return this.nodes.size;
  }

  /**
   * Rebuild canonical history through the parent, preserving item boundaries.
   * ADR-0050 §3: the rebuild truncates AT the most recent compaction barrier —
   * a reader never crosses one — and drops replayed `compaction_trigger`
   * directives (:114), which would re-trigger compaction on every turn.
   */
  public buildInput(parentId: string): { sessionId: string; input: InputItem[]; compactionOrigin?: ResponsesCompactionOrigin } | null {
    const seen = new Set<string>();
    let sessionId: string | undefined;
    this.holdEviction = true;
    try {
      const parent = this.get(parentId);
      if (!parent) return null;
      sessionId = parent.sessionId;
      const segments: InputItem[][] = [];
      let cur = parent;
      let compactionOrigin: ResponsesCompactionOrigin | undefined;
      while (true) {
        if (seen.has(cur.id)) return null;
        seen.add(cur.id);
        const items = [...cur.input, ...cur.output];
        const segment = truncateAtMostRecentBarrier(items);
        segments.push(segment);
        if (segment !== items) {
          compactionOrigin = cur.compactionOrigin;
          break;
        }
        if (!cur.parent) break;
        const previous = this.get(cur.parent);
        if (!previous) return null;
        cur = previous;
      }
      return {
        sessionId: parent.sessionId, input: dropCompactionTriggers(segments.reverse().flat()),
        ...(compactionOrigin ? { compactionOrigin } : {}),
      };
    } finally {
      this.holdEviction = false;
      if (this.persist && sessionId !== undefined) this.pinChain(parentId, [...seen], sessionId);
      this.sweep();
    }
  }

  /**
   * The newest resolved chain always stays resident; older chains are dropped
   * LRU once the pinned count passes its limits. Ids shared with a newer chain
   * are not duplicated in memory — nodes live in one map.
   */
  private pinChain(tailId: string, ids: string[], sessionId: string): void {
    this.unpinChain(tailId);
    for (const id of ids) this.pinnedRefs.set(id, (this.pinnedRefs.get(id) ?? 0) + 1);
    this.pinnedTotal += ids.length;
    this.pinnedChains.set(tailId, { ids, sessionId });
    for (const key of this.pinnedChains.keys()) {
      if (key === tailId) break;
      if (this.pinnedChains.size <= PINNED_CHAIN_LIMIT && this.pinnedTotal <= PINNED_NODE_BUDGET) break;
      this.unpinChain(key);
    }
  }

  private unpinChain(tailId: string): void {
    const entry = this.pinnedChains.get(tailId);
    if (!entry) return;
    this.pinnedChains.delete(tailId);
    for (const id of entry.ids) {
      const refs = (this.pinnedRefs.get(id) ?? 1) - 1;
      if (refs > 0) this.pinnedRefs.set(id, refs);
      else this.pinnedRefs.delete(id);
    }
    this.pinnedTotal = Math.max(0, this.pinnedTotal - entry.ids.length);
  }

  private unpinSession(sessionId: string): void {
    for (const [tailId, entry] of this.pinnedChains) {
      if (entry.sessionId === sessionId) this.unpinChain(tailId);
    }
  }

  public purgeExpired(): void {
    const now = Date.now();
    let removed = false;
    for (const [id, node] of this.nodes) {
      if (now - node.createdAt > MAX_AGE_MS) {
        this.nodes.delete(id);
        removed = true;
      }
    }
    for (const [key, source] of this.compactionOrigins) {
      if (now - source.createdAt > MAX_AGE_MS) this.compactionOrigins.delete(key);
    }
    if (this.persist) {
      for (const [id, entry] of this.persist.index) {
        if (now - entry.createdAt <= MAX_AGE_MS) continue;
        this.persist.index.delete(id);
        removed = true;
      }
      if (removed) void this.compact();
    }
  }

  private sweep(): void {
    if (this.holdEviction) return;
    const cap = this.persist ? HOT_NODES : MAX_NODES;
    if (this.nodes.size <= cap) return;
    for (const id of this.nodes.keys()) {
      if (this.nodes.size <= cap) break;
      if (this.pinnedRefs.has(id)) continue;
      this.nodes.delete(id);
    }
  }

  public clear(): void {
    this.nodes.clear();
    this.compactionOrigins.clear();
    this.pinnedChains.clear();
    this.pinnedRefs.clear();
    this.pinnedTotal = 0;
    if (this.persist) {
      this.persist.index.clear();
      this.persist.pending.clear();
      void this.compact();
    }
  }

  /**
   * Purge every node of ONE session (console session delete). Chain nodes are
   * session-scoped by construction: a continuation inherits the parent's
   * `sessionId`, so a whole chain disappears together. Mirrors `clear()`'s
   * disk discipline — with persistence on, the recovery log is rewritten so
   * the purged conversation cannot be replayed on the next boot.
   *
   * Deleting the nodes is what makes the session delete durable: a surviving
   * node would rebuild its input and rebind `routerOptions.sessionId` on the
   * client's next `previous_response_id` turn, re-minting the session the
   * operator just deleted.
   */
  public deleteBySession(sessionId: string): number {
    this.unpinSession(sessionId);
    const removed = new Set<string>();
    for (const [id, node] of this.nodes) {
      if (node.sessionId !== sessionId) continue;
      this.nodes.delete(id);
      removed.add(id);
    }
    if (this.persist) {
      for (const records of [this.persist.index, this.persist.pending]) {
        for (const [id, entry] of records) {
          if (entry.sessionId !== sessionId) continue;
          records.delete(id);
          removed.add(id);
        }
      }
      if (removed.size > 0) void this.compact();
    }
    return removed.size;
  }

  public enablePersistence(opts: RespStorePersistenceOptions): RespStoreReplayStats {
    if (this.persist) throw new Error('[resp-store] persistence already enabled');
    const stats: RespStoreReplayStats = { loaded: 0, expired: 0, malformed: 0, oversized: 0 };
    this.persist = {
      filePath: opts.filePath,
      maxNodeBytes: opts.maxNodeBytes ?? DEFAULT_MAX_NODE_BYTES,
      maxTotalBytes: (opts.maxTotalMB ?? DEFAULT_MAX_TOTAL_MB) * 1024 * 1024,
      writeChain: Promise.resolve(),
      appendsSinceCompact: 0,
      fileBytes: 0,
      compactPromise: null,
      compactDirty: false,
      index: new Map(),
      pending: new Map(),
    };
    try {
      fs.mkdirSync(path.dirname(opts.filePath), { recursive: true });
    } catch (err) {
      this.warns.warn('resp-store-mkdir', `[resp-store] cannot create log directory: ${(err as Error).message}`);
    }
    const p = this.persist;
    let raw: Buffer;
    try {
      raw = fs.readFileSync(opts.filePath);
      p.fileBytes = raw.length;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') {
        // Offsets are derived from the log we just failed to read; appending
        // behind that blind spot would index the wrong bytes. Stay memory-only
        // for this process and leave the existing log untouched.
        this.persist = undefined;
        stats.recoveryDisabled = true;
        this.warns.warn('resp-store-log-unreadable',
          `[resp-store] recovery log unreadable (${code ?? (err as Error).message}) — this process runs memory-only; the existing log is left untouched.`);
      }
      return stats;
    }
    const now = Date.now();
    for (let offset = 0; offset < raw.length;) {
      const end = raw.indexOf(10, offset);
      const next = end === -1 ? raw.length : end + 1;
      const entryOffset = offset;
      const line = raw.toString('utf8', offset, next);
      offset = next;
      if (!line.trim()) continue;
      // Oversized is a STAT, not a filter: the line is loaded anyway — a
      // skipped node would silently break its chain on restart (ADR-0050 §5).
      if (next - entryOffset > p.maxNodeBytes) stats.oversized++;
      let node: RespNode | null = null;
      try {
        node = nodeFromJson(JSON.parse(line));
      } catch {
        stats.malformed++;
        continue;
      }
      if (!node) {
        stats.malformed++;
        continue;
      }
      if (now - node.createdAt > MAX_AGE_MS) {
        stats.expired++;
        continue;
      }
      p.index.set(node.id, { offset: entryOffset, bytes: next - entryOffset, createdAt: node.createdAt, sessionId: node.sessionId });
      this.indexCompaction(node);
    }
    const recent = [...p.index.entries()].sort(([, a], [, b]) => a.createdAt - b.createdAt).slice(-HOT_NODES);
    for (const [id, entry] of recent) {
      const node = nodeFromJson(JSON.parse(raw.toString('utf8', entry.offset, entry.offset + entry.bytes)));
      if (node) this.nodes.set(id, node);
    }
    stats.loaded = p.index.size;
    this.sweep();
    if (stats.expired || stats.malformed || (raw.length > 0 && raw[raw.length - 1] !== 10)
      || (p.fileBytes > p.maxTotalBytes && p.index.size > 1)) void this.compact();
    return stats;
  }

  private persistAppend(node: RespNode): void {
    const p = this.persist;
    if (!p) return;
    let line: string;
    try {
      line = JSON.stringify(node) + '\n';
    } catch (err) {
      this.warns.warn('resp-store-serialize', `[resp-store] cannot serialize node for the recovery log: ${(err as Error).message}`);
      return;
    }
    const bytes = Buffer.byteLength(line);
    p.pending.set(node.id, node);
    if (bytes > p.maxNodeBytes) {
      // Warn-only: the node is chain-critical (ADR-0050 §5). Persisting it
      // keeps `previous_response_id` chains intact across restarts.
      this.warns.warn('resp-store-oversized',
        `[resp-store] node ${node.id} (${bytes}B) exceeds the per-node warn threshold — persisted anyway, skipping it would break its chain on restart.`);
    }
    p.appendsSinceCompact++;
    p.writeChain = p.writeChain
      .then(async () => {
        if (p.pending.get(node.id) !== node) return;
        const offset = p.fileBytes;
        await fs.promises.appendFile(p.filePath, line, { mode: 0o600 });
        p.fileBytes += bytes;
        if (p.pending.get(node.id) === node) {
          p.index.set(node.id, { offset, bytes, createdAt: node.createdAt, sessionId: node.sessionId });
        }
        if (p.fileBytes > p.maxTotalBytes && p.index.size > 1 && !p.compactPromise) void this.compact();
      })
      .catch((err) => {
        this.warns.warn('resp-store-write-failed',
          `[resp-store] recovery log write failed (${(err as Error).message}) — persistence degraded to memory-only until the next successful write.`);
        // A failed append can leave a partial line. Restore the last published
        // boundary so later offsets and the next boot's replay stay aligned; if
        // the cut itself fails, adopt the real size so new offsets are honest.
        try {
          fs.truncateSync(p.filePath, p.fileBytes);
        } catch {
          try {
            p.fileBytes = fs.statSync(p.filePath).size;
          } catch {
            // Keep the accounting we have; the next append retries the write.
          }
        }
      })
      .finally(() => {
        if (p.pending.get(node.id) === node) p.pending.delete(node.id);
      });
    if (p.appendsSinceCompact >= COMPACT_EVERY_APPENDS && !p.compactPromise) {
      p.appendsSinceCompact = 0;
      void this.compact();
    }
  }

  public async compact(): Promise<void> {
    const p = this.persist;
    if (!p) return;
    p.compactDirty = true;
    if (p.compactPromise) {
      await p.compactPromise;
      return;
    }
    const run = (async () => {
      try {
        while (p.compactDirty) {
          p.compactDirty = false;
          // Serialize compaction onto `writeChain` so concurrent `appendFile`
          // calls queue after `rename` instead of being overwritten, and re-run
          // if a delete/clear arrives while a compaction step is in flight.
          const step = p.writeChain
            .then(async () => {
              const now = Date.now();
              const raw = p.fileBytes > 0 ? await fs.promises.readFile(p.filePath) : Buffer.alloc(0);
              const live = [...p.index.entries()]
                .filter(([, entry]) => now - entry.createdAt <= MAX_AGE_MS)
                .sort(([, a], [, b]) => b.createdAt - a.createdAt);
              let budget = p.maxTotalBytes;
              const kept: { id: string; entry: DiskNode; line: Buffer }[] = [];
              for (const [id, entry] of live) {
                const record = raw.subarray(entry.offset, entry.offset + entry.bytes);
                if (record.length !== entry.bytes) throw new Error('Recovery log ended inside an indexed record');
                const line = record[record.length - 1] === 10 ? record : Buffer.concat([record, Buffer.from('\n')]);
                const bytes = line.length;
                if (bytes > budget && kept.length > 0) break;
                // A single node larger than the whole budget still wins over an
                // empty log (ADR-0050 §5): chain integrity beats the trim.
                if (bytes > budget) budget = 0;
                else budget -= bytes;
                kept.push({ id, entry, line });
              }
              const tmp = `${p.filePath}.tmp`;
              kept.reverse();
              const compacted = Buffer.concat(kept.map(({ line }) => line));
              await fs.promises.writeFile(tmp, compacted, { mode: 0o600 });
              // Publish bytes and offsets together. A delete during the write
              // has already scheduled another pass and must stay invisible.
              fs.renameSync(tmp, p.filePath);
              const index = new Map<string, DiskNode>();
              let offset = 0;
              for (const { id, entry, line } of kept) {
                if (p.index.get(id) === entry) index.set(id, { ...entry, offset, bytes: line.length });
                offset += line.length;
              }
              p.index = index;
              p.fileBytes = compacted.length;
              p.appendsSinceCompact = 0;
            })
            .catch((err) => {
              this.warns.warn('resp-store-compaction-failed',
                `[resp-store] recovery log compaction failed (${(err as Error).message}) — the old log file stays in effect.`);
            });
          p.writeChain = step;
          await step;
        }
      } finally {
        p.compactPromise = null;
      }
    })();
    p.compactPromise = run;
    await run;
  }

  public async flushPersistence(): Promise<void> {
    const p = this.persist;
    if (!p) return;
    while (true) {
      const target = p.compactPromise ?? p.writeChain;
      await target;
      if (!p.compactPromise && p.writeChain === target) return;
    }
  }
}
